# Know Your Agent K4 — Disputes & Liability (migration 033, agent evidence in representment, liability rules that only propose, `OPERATOR_RESERVE` and analyst-initiated recovery, the friendly-fraud evaluation, KYA governance, the Liability page) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

> **Read first — corrections from the K2 final review (2026-12-25). They override the text below where the two differ.**
> - Forged, replayed, dead-key and unknown-mandate checkouts have no signed amount. K2's hand-over answers `amount_unknown` and nothing reaches Payments, so they never become a dispute.
> - `accepted_invalid` and the platform rule can therefore only fire for refusals with an amount: those made after the mandate was read. Beside the mandate codes that is only the rare key, agent or operator stopped while its request was being checked.
> - The ruling "forged / dead-key / replayed → platform" (ruling 1, assumption A6, the cause `invalid_accepted`) has no case in K2's data. Report it as empty, or redesign the cause, before Task 5.
> - K4 reads the reservation's state (`mandate.reservations[id].state`: absent = held, `settled`, `released`), not only `verification.outcome`: the outcome can be missing, or `conflict`, while the reservation is final.

**Goal:** When a purchase made by an AI agent is charged back, the platform gathers what it can prove (the agent's signature, the account holder's signed mandate, the request log), proposes who should carry the loss, and lets analysts confirm it and, if it is the operator, recover the amount once from that operator's reserve.

**Architecture:** Disputes stay in the P3 lifecycle. Payments and KYA still import nothing from each other: the gateway injects an `agentEvidence` function into Payments and a read-only dispute reader into KYA. A pure rule set in `agents/core/agent-identity/` proposes; `services/kya/liability/` stores the case, takes the analyst decisions and posts to the existing ledger under deterministic entry ids.

**Tech stack:** as K1–K3 (Node 24 ES modules, Express 4, Postgres JSONB through `db_ops`, vitest 4, React 19). No new dependency.

**Spec (binding):** `docs/superpowers/specs/2026-12-19-know-your-agent-design.md`, K4 row of §2, §4 (`kya_liability`), §7, §8 (disputes), §9, §10 (Liability), §11. **Branch:** `feature/kya-4`, from the finished K2 (and K3, if it is done).

**Status when written:** read at `feature/kya-1` @ `0254640` (K1 code only). The K2 and K3 plans are used below as files; K2 building was just starting, and none of its code was read. The code blocks marked **[executed]** were run in a scratch copy outside the repository with the tests shown here: all green. The existing Payments, payment-risk, KYA and ledger unit tests that can run there (some need files left out of the copy) gave the same result with and without the K4 code, except three expected ones: the ledger account pin and the list of KYA stores in `stores.test.js` (both Task 1), and the domain-separation test (allow-list, Task 5). Everything else is unexecuted. Nothing was run against Docker, databases, Redis, Kafka, the gateway or a paid API.

---

## Spec coverage

| Spec item | Task |
|---|---|
| §7 chargebacks on agent purchases run in the P3 lifecycle | 3, 5, 7 |
| §7 evidence: mandate, signature, request log; cited-field check covers them | 2, 3 |
| §7 rules principal / operator / platform; propose only | 2, 4 |
| §7 analyst confirms; balanced, idempotent, analyst-initiated postings; `OPERATOR_RESERVE` | 1, 4 |
| §4 migration 033 `kya_liability` | 1 |
| §9 `risk_events` domain `kya`, kind `liability_assigned`, no identity data | 4 |
| §8 dispute scenarios and their lookalikes; label wall | 5 |
| §11 held-out 3401–3406 once; win rate with and without mandate evidence | 5, 7b |
| §11 adversarial: double liability posting, reserve overdraw | 1, 4, 7a |
| Governance: fairness, coverage, model and policy cards | 6 |
| §10 Liability page | 6 |
| Paid drafter ≤ $2, controller only | 7b |

---

## Assumed from K2 and K3

Task 0 checks every line against the code. A different **name** is recorded in the ledger and mapped in the task brief. A missing **capability** uses the fallback, or stops for the controller.

| # | From | Assumption | Used in | Fallback |
|---|---|---|---|---|
| A1 | K2 | `pay_checkouts.data.agentRequestRef` (`KRQ-…`), present exactly on agent checkouts, indexed; also returned by `CheckoutStore.get` | 3, 4 | none: stop |
| A2 | K2 | `checkoutIdFor(requestId)` / `requestIdOfCheckout(checkoutId)` in `services/kya/ids.js` | 5 | read the ref from the checkout |
| A3 | K2 | `verificationService.byCheckout(checkoutId)` → `kya_verifications` row with `requestId, checkoutId, codes, result, hijack { level 0–3, degraded }` | 2 | without a row no principal is ever proposed (`evidence_missing`) |
| A4 | K2 | `mandate.reservations[id]` = `{ amountCents, counterparty, category, checkoutRef, requestId, at, state?, finalAt? }`; a chargeback does not change it | 2 | none: stop |
| A5 | K2 | The Payments checkout's `merchantId` equals the `counterparty` of the signed request, and amount and currency are the same | 2 | **none: stop.** If they differ, every case becomes `evidence_inconsistent` |
| A6 | K2 | `invalid` checkouts still reach Payments while `TS-KYA-REFUSE` is in shadow | 2, 5 | the `platform` and `outside_mandate` cases cannot occur; report them as empty |
| A7 | K2 | `services/kya/risk-events.js` writes `RE-KYA-` rows directly (`getById` before `insert`, capped per hour) | 4 | Task 4 adds a writer on that pattern |
| A8 | K2 | Simulator: `planK2Run(…)`, runner hooks `burst` and `onCheckout`, `payment-event.js`, `listing_redirect` (a hijacked purchase **inside** the mandate) | 5 | none: stop |
| A9 | K2 | `kya_actions` rows with `policyId`, `mode`, `outcome` (`would_have` …), `subjectId`; `KYA_PACK` with 4 policies (39 in total) | 6 | fairness shows only liability rates |
| A10 | K2 | Boot probes extra tables separately (`KYA_K2_TABLES`), so a missing migration turns off only its own part | 1, 4 | K4 does the same for 033 |
| A11 | K3 | `replayAgentCommerce({ plan, hooks })`: offline ingress → verification → Payments ingestion on the memory database, returning `getDb` | 5 | K2's `evaluation/kya/replay.js` with `k2: true` plus a hand-over to Payments ingestion, added in Task 5 |
| A12 | K3 | `domain-separation.test.js` has an exact file-to-file allow-list | 5 | Task 5 adds one for its own two files |
| A13 | K3 | **Optional:** `ReputationService.record({ code, sourceType, sourceId, … })` | 4 | not called |
| A14 | K3 | **Optional:** `services/kya/model/card.js`, TS-KYA-MODEL (40 policies) | 6 | the card says `not_available`; 39 policies |
| A15 | both | Seeds 3070, 3071, 3073, 9341 and migration 033 are free | all | controller renames before Task 1 |

K4 works without K3. `kya_behaviour`, farms and reputation are never an input to a liability rule; the page may show them as context.

---

## Rulings

Each: **decision** — why — cost if wrong.

**Liability**

1. **The rules are ordered, and an agent acting outside its mandate goes before "the platform accepted it".** Every out-of-mandate purchase that reaches a dispute was also an `invalid` checkout accepted in shadow, so with the platform rule first, the spec's "outside the mandate → operator" could never apply. Order: a crypto or key failure accepted → platform; key confirmed compromised → operator; outside the mandate → operator, with the extra code `platform_accepted_invalid`; then nobody; then principal. — Cost: an operator is proposed for a loss the platform could have refused. The code shows this to the analyst, who can override. **Open question 1.**
2. **There is a fourth answer: nobody (`party: null`).** Unverified requests, a suspected key, a hijack signal, missing or conflicting evidence. The principal is proposed only when everything needed was checked and held. — The spec names three parties and is silent here; blaming the account holder by default would be the harmful error. — Cost: more manual decisions.
3. **A rule never moves money and never confirms.** It writes a proposal. Same principle as K1: analysts act.
4. **Evidence is derived again from stored rows each time.** The account holder's signature is verified again over the stored mandate, and the scope is read from the signed document, not from the row. — An edited row is then not evidence. — Cost: one signature check per evaluation.
5. **"Later shown compromised" means the operator revoked the key as `key_compromised` after the purchase.** A platform revocation `key_compromise_suspected` is only a suspicion → nobody. — Known limit: the operator reports the reason itself and has a motive to choose another one.

**Two people**

6. **Existing rule kept, extended where KYA money moves.** P3's own actions stay single-reviewer. In KYA: confirming the proposed party takes one reviewer; confirming another party, or anything after a reopening, takes two different reviewers within 24 h; the recovery must be made by someone other than the confirming reviewer; the reversal by someone other than whoever made or finished the recovery. — So no single person can both blame an operator and take the money. — Cost: at least two reviewers must be available.

**Money**

7. **Entry ids are derived from the posting key.** `db_ops.insert` is an upsert and there are no transactions or cross-process locks. Two processes that post the same recovery therefore write the same two rows. — The P3 ledger adapter depends on an in-process lock for this.
8. **The deterministic write is a separate ledger method, `recordWithId`.** `POST /ledger/record` passes the request body to `record()`; an entry id accepted there would let a caller overwrite any row. `record()` and `reverse()` refuse the three reserve types and the reserve account.
9. **A half-written pair is finished on retry, never re-posted.** P3 leaves it as `imbalanced` for a person, because its ids are random. Here the missing leg has a known id. The surviving leg is compared field by field first; anything unexpected is `posting_conflict`, final. The sweep only adopts complete pairs; it never writes to the ledger.
10. **Full amount or nothing.** If the reserve holds less than the loss, the answer is 422 `reserve_insufficient` and nothing is written; it works after a deposit. — Partial recovery needs a receivable, which the spec does not ask for.
11. **The balance fails closed.** A debit always counts; a credit only when its other leg exists; a row on the reserve account that KYA did not write stops recovery (`reserve_unreadable`). `getBalance()` is not used: it reads at most 50,000 rows.
12. **Only a finished loss can be recovered.** The dispute is `lost` or `accepted`, its follow-ups are done, it is not flagged, and its loss is posted for exactly the disputed amount. Terminal P3 disputes cannot reopen in code. If the facts nevertheless change after a recovery, the sweep flags `recovery_basis_gone` and an analyst reverses. Nothing is reversed automatically.
13. **`pay_losses` stays gross.** Recovery credits `FRAUD_LOSS` in the ledger; the Liability page shows gross, recovered and net. Payments tables are never written by KYA.
14. **Ledger rows carry an opaque subject** (`krv_` + keyed hash of the operator id), because two ledger read routes are open. No operator, dispute or checkout id appears in a row.
15. **Deposits: one reviewer, idempotent on a client reference, at most $100,000.** No withdrawals (out of scope).

**Representment**

16. **Agent facts are F14–F20 and exist only on agent disputes.** Facts, ids, manual packet, strength and drafter prompt of every other dispute stay byte-identical (golden file). They sit in the `fraud` template only: a mandate says nothing about delivery.
17. **Agent facts do not count toward the evidence strength,** so the live simulated issuer does not reward them (see the next section).
18. **The evidence row stays a snapshot, but a stale claim cannot be sent.** `submit` compares the cited agent facts with their present values and refuses with 409 `agent_evidence_changed`. The analyst then edits the packet without that claim.
19. **If KYA is off when a dispute is assembled,** assembly is retried for a quarter of the response window; after that the seven facts are stored as unavailable, so a KYA outage cannot cost a deadline.

**Other**

20. **`kya_liability` has its own table map** (`KYA_K4_TABLES`). A missing 033 turns off liability only.
21. **Evaluation decisions:** next section.
22. **Reputation feedback (K3, optional):** on confirmation, `ReputationService.record` with `rep_liability_confirmed` for the operator party. Not built if K3 is absent, and first to be cut.

---

## How the evaluation avoids measuring its own rule

The simulated issuer decides disputes from the strength of the cited evidence. If K4 added "mandate evidence raises the win probability" to it, the evaluation would report the number typed into the simulator. So:

1. **No mandate rule goes into the simulator.** `sim-issuer-decision-v1`, its weights and `dispute-evidence-v1.json` stay unchanged. In the live system a mandate therefore wins nothing extra; it helps the analyst and the liability decision.
2. **The main result does not use the issuer at all.** It compares evidence and proposals with ground truth: how often a friendly-fraud dispute has complete, supporting evidence; how often evidence wrongly supports the platform when the account holder is a real victim; and the full table of true cause × proposed party.
3. **The win rate is reported as a sensitivity table, not as a finding.** Both arms use the same dispute, the same base evidence and the same random roll; the only difference is whether the agent facts are cited. How much an issuer would credit them is unknown, so it is an explicit assumption `r`, fixed in advance at 0, 0.25, 0.5 and 1. All four rows are always shown; none is the headline. The function lives in `evaluation/` only.
4. **`r = 0` is a control:** it must give exactly zero difference, otherwise the comparison is broken and nothing is written.
5. **The harm is shown next to the gain:** for each `r`, additional disputes won against real victims.

What it still cannot show, and the report says so: the difference is never negative by construction; the causes and the evidence come from the same simulator, so good agreement proves that the rules work as designed, not that they are right about real disputes; how often each cause occurs is a choice, so no overall rate is a forecast.

---

## Global constraints

- Everything in `.superpowers/sdd/2026-12-21-kya-1-identity-credentials/constraints.md` applies. In particular: no policy, containment or control mode changes; no `/mode`, `/rollback`, `PATCH`/`POST /policies`, `POST /auto-demotion/run`; never `npm run eval:safety`; `.env` is checked with `grep -q` only.
- Subagents may run `npx vitest run …`, `npx vite build`, `npx eslint .`, `npm run kya:evaluate-friendly-fraud -- --seeds 9341` and the simulator with `--help` / `--dry-run`. Never migrations, the gateway, Docker, Postgres, Redis, Kafka, integration suites, calibration, held-out or paid runs.
- `agents/core/agent-identity/` never imports `services/`, `evaluation/` or the gateway and never names buyers, sellers, merchants or the marketplace. `agents/core/payment-risk/` never names buyers, sellers or the marketplace.
- KYA and Payments import nothing from each other. The gateway composes. The only exceptions are the two evaluation files named in Task 5 and their tests.
- Label wall: nothing outside the simulator and `evaluation/` reads `kya_ground_truth`; no id, code, event or log names a cause.
- All money inside KYA is integer cents. Every `db_ops` call is awaited and goes through the factory.
- K4 registers no policy. The user alone promotes one.
- Implementers work one at a time. Commits end with `Co-Authored-By: Claude Opus 5.6 <noreply@anthropic.com>`. Merges and pushes only on the user's explicit choice.
- **Approved by the user for K2–K4 (ledger, 2026-12-24):** new kya tables in live Postgres, gateway restarts, simulated live runs, test reviewers, paid AI ≤ $2 per stage. **Still ask:** merge, push, Redis restart, any policy mode.

**Seeds** (add to `evaluation/kya/seeds.js`; the simulator's `seed-rules.js` restates them): calibration 3101–3106 (shared), held-out 3401–3406 (once), live kept 3070, disposable 3071, integration 3073, smoke 9341.

**Lock order, everywhere:** liability case → operator reserve. Never the reverse. No Payments lock is ever taken by KYA.

**Known limit:** the overdraw check relies on one gateway process, like the P3 locks. Two gateways could overdraw a reserve with two *different* recoveries at the same moment. They cannot post the *same* recovery twice (ruling 7).

---

## Tasks at a glance

| # | Task | Can be cut first |
|---|---|---|
| 0 | Set-up (controller) | |
| 1 | Migration 033, ledger, reserve postings | |
| 2 | Liability rules and agent evidence | |
| 3 | Agent evidence in representment | stale-claim check (ruling 18) — keep if at all possible |
| 4 | Liability service, API, wiring, cleanup | reputation feedback (ruling 22) |
| 5 | Simulator disputes and friendly-fraud evaluation | `key_retired` lookalike |
| 6 | Governance and Liability page | overview card; fairness by country; paid drafter check in 7b |
| 7a | Integration suite and docs | |
| 7b | Live verification (controller) | |

**Cut order if time runs out:** (1) reputation feedback, (2) overview card, (3) fairness dimension country, (4) paid drafter run, (5) policy-card texts beyond the generated ones, (6) `reopen` (then a wrong confirmation is final and must be documented). **Never cut:** the money and security tests, the label wall, the write-once evaluation, 7b.

Tasks 1 and 2 do not depend on K2 code and can start early. Task 3 needs only A1.

---

### Task 0: Set-up (controller)

- [ ] Branch `feature/kya-4`; working tree clean; record HEAD. Full `npx vitest run` as the baseline.
- [ ] Check A1–A15 against the code. Look at A5 first, on a stored simulated checkout. Write the differences into `.superpowers/sdd/2026-12-24-kya-4-disputes-liability/progress.md`.
- [ ] Read-only snapshot: policies with modes, capability manifests, controls, counts of `pay_*`, `kya_*`, `financial_ledger`, `risk_events`, `cases`, `safety_audit_log`; sums per `accountType` of `financial_ledger`; the kept runs.
- [ ] Confirm that no `financial_ledger` row uses account `OPERATOR_RESERVE`.

---

### Task 1: Migration 033, ledger, reserve postings

**Files**
- Create: `backend/shared/common/migrations/033-kya-liability.{js,pg.sql}`, `backend/services/kya/k4-tables.js`, `backend/services/kya/liability/reserve-ledger.js`, `backend/services/kya/__tests__/{migration-033,reserve-ledger}.test.js`
- Modify: `migrations/index.js`, `init-postgres.sql` (after the 032 block, or the last one present), `database.js` (id map only), `services/kya/{stores,constants,public-codes}.js`, `agents/core/agent-identity/hashing.js`, `agents/core/safety/governance/audit-log.js`, `services/financial-platform/services/ledger.js`, `services/payments/__tests__/ledger-adapter.test.js` (the account list pin gains `OPERATOR_RESERVE`), `services/kya/__tests__/stores.test.js` (the table list pin gains `kya_liability`)

**Migration 033** (pattern of 030; idempotent; twins; no change to stored rows)
- Table `kya_liability` (`liability_id TEXT PRIMARY KEY, data JSONB NOT NULL, created_at, updated_at`). Indexes: unique on `disputeId`; `status`; `operatorId`; `runId`.
- `kya_requests ((data->>'reservationId'))` where not null.
- Inside `DO $$ … to_regclass(…) … $$` as K2 does for Payments tables: `financial_ledger ((data->>'sellerId'))`; `pay_disputes ((data->>'agentPurchase'))` where not null. The JS twin leaves these two out.

**Small additions**
- `k4-tables.js`: `KYA_K4_TABLES = { kya_liability: 'liability_id' }`, `isMissingKyaK4Table(err)`. `KYA_TABLES` stays unchanged. `KyaStore` finds the key column and id field for it the way K2/K3 did for theirs.
- `STORE_FIELDS.kya_liability`: `liabilityId, disputeId, checkoutId, requestId, mandateId, agentId, operatorId, keyRef, status, version, proposal, pendingApproval, confirmed, reopened, recovery, attention, attentionCodes, history, createdAt, updatedAt, runId, simulated`. `createKyaStores` gains `liability`.
- `HASH_KINDS.reserve = 'krv_'`.
- `KYA_AUDIT_TYPES` and `AUDIT_EVENT_TYPES` gain `liabilityApprovalRecorded: 'kya.liability_approval_recorded'`, `liabilityConfirmed: 'kya.liability_confirmed'`, `liabilityReopened: 'kya.liability_reopened'`, `liabilityRecovered: 'kya.liability_recovered'`, `recoveryReversed: 'kya.recovery_reversed'`, `reserveDeposited: 'kya.reserve_deposited'`. The audit log drops summary keys that end in "key": use `postingRef`.
- `KYA_CODES`: every new code thrown below, plus `migration_033_missing`, `liability_off`.

**Status values:** `proposed → confirmed → recovered → reversed`; `confirmed | reversed → proposed` by reopening.

**`ledger.js` [executed]**

```diff
--- a/backend/services/financial-platform/services/ledger.js
+++ b/backend/services/financial-platform/services/ledger.js
@@ -24,7 +24,7 @@
 
 const ACCOUNT_TYPES = [
   'SELLER_WALLET', 'SELLER_ESCROW', 'SELLER_RESERVE',
-  'PLATFORM_REVENUE', 'PLATFORM_ESCROW', 'SETTLEMENT', 'SUSPENSE', 'FRAUD_LOSS'
+  'PLATFORM_REVENUE', 'PLATFORM_ESCROW', 'SETTLEMENT', 'SUSPENSE', 'FRAUD_LOSS', 'OPERATOR_RESERVE'
 ];
 
 const TRANSACTION_TYPES = {
@@ -45,9 +45,16 @@
   DISPUTE_LOSS:        { debit: 'FRAUD_LOSS',        credit: 'SUSPENSE',         description: 'Lost or accepted chargeback moved from suspense to fraud loss' },
   FRAUD_WRITE_OFF:     { debit: 'FRAUD_LOSS',        credit: 'PLATFORM_ESCROW',  description: 'Analyst write-off of an unrecoverable fraud amount' },
   FRAUD_REFUND:        { debit: 'FRAUD_LOSS',        credit: 'SETTLEMENT',       description: 'Analyst refund of a fraudulent checkout' },
+  OPERATOR_RESERVE_DEPOSIT:   { debit: 'SETTLEMENT',       credit: 'OPERATOR_RESERVE', description: 'Reserve paid in by an agent operator' },
+  OPERATOR_RECOVERY:          { debit: 'OPERATOR_RESERVE', credit: 'FRAUD_LOSS',       description: 'Dispute loss recovered from an operator reserve' },
+  OPERATOR_RECOVERY_REVERSAL: { debit: 'FRAUD_LOSS',       credit: 'OPERATOR_RESERVE', description: 'Recovery returned to the operator reserve' },
   REVERSAL:            { debit: null,                  credit: null,               description: 'Reversal of previous entry' }
 };
 
+export const MANAGED_TYPES = Object.freeze(['OPERATOR_RESERVE_DEPOSIT', 'OPERATOR_RECOVERY', 'OPERATOR_RECOVERY_REVERSAL']);
+const MANAGED_ENTRY_ID_RE = /^LED-KLG-[A-P]{16}$/;
+const managed = () => { throw Object.assign(new Error('managed_type'), { code: 'managed_type' }); };
+
 class FinancialLedger {
   constructor() {
     this.stats = {
@@ -60,13 +67,23 @@
    * Record a double-entry transaction.
    * Creates exactly 2 entries: one DEBIT and one CREDIT.
    */
-  async record({ type, sellerId, amount, currency = 'USD', reference, metadata = {}, description }) {
+  async record(input) {
+    // The generic entry point (POST /ledger/record passes the request body) may neither use these types nor name the reserve account.
+    if (MANAGED_TYPES.includes(input?.type) || [input?.metadata?.debitAccount, input?.metadata?.creditAccount].includes('OPERATOR_RESERVE')) managed();
+    return this._write(input, { entryId: `LED-${Date.now().toString(36).toUpperCase()}-${Math.random().toString(36).substring(2, 6).toUpperCase()}`, timestamp: new Date().toISOString() });
+  }
+
+  async recordWithId(input, { entryId, timestamp } = {}) {
+    if (!MANAGED_TYPES.includes(input?.type)) managed();
+    if (!MANAGED_ENTRY_ID_RE.test(String(entryId)) || Number.isNaN(Date.parse(timestamp))) throw Object.assign(new Error('entry_id_invalid'), { code: 'entry_id_invalid' });
+    return this._write(input, { entryId, timestamp });
+  }
+
+  async _write({ type, sellerId, amount, currency = 'USD', reference, metadata = {}, description }, { entryId, timestamp }) {
     if (!type || !TRANSACTION_TYPES[type]) throw new Error(`Invalid transaction type: ${type}`);
     if (!amount || amount <= 0) throw new Error('Amount must be positive');
 
     const txType = TRANSACTION_TYPES[type];
-    const entryId = `LED-${Date.now().toString(36).toUpperCase()}-${Math.random().toString(36).substring(2, 6).toUpperCase()}`;
-    const timestamp = new Date().toISOString();
     const db_ops = getDbOps();
 
     // Debit entry
@@ -138,6 +155,7 @@
 
     if (original.length !== 2) throw new Error(`Cannot find balanced pair for ${originalEntryId}`);
 
+    if (original.some(e => MANAGED_TYPES.includes(e.transactionType))) managed();
     const debit = original.find(e => e.entryType === 'DEBIT');
     const credit = original.find(e => e.entryType === 'CREDIT');
 
@@ -315,7 +333,8 @@
         PLATFORM_ESCROW: 'Funds in transit between buyer and seller',
         SETTLEMENT: 'Bank settlement account for external transfers',
         SUSPENSE: 'Unmatched or disputed funds pending resolution',
-        FRAUD_LOSS: 'Fraud and chargeback losses (expense)'
+        FRAUD_LOSS: 'Fraud and chargeback losses (expense)',
+        OPERATOR_RESERVE: 'Reserve paid in by agent operators, spent on recovered dispute losses'
       }[type] || type
     }));
   }
```

**`services/kya/liability/reserve-ledger.js` [executed]**

```js
// backend/services/kya/liability/reserve-ledger.js
import { getLedger, TRANSACTION_TYPES } from '../../financial-platform/services/ledger.js';
import { queryAllWhere, rowData } from '../../../agents/core/account-security/fields.js';
import { letterIdFor } from '../../../agents/core/agent-identity/ids.js';
import { KyaError } from '../registry.js';

export const LEDGER_SOURCE = 'kya';
export const MAX_POSTING_CENTS = 10_000_000;
export const POSTING_KINDS = Object.freeze({ deposit: 'OPERATOR_RESERVE_DEPOSIT', recovery: 'OPERATOR_RECOVERY', reversal: 'OPERATOR_RECOVERY_REVERSAL' });
const ACCOUNT = 'OPERATOR_RESERVE';
const TYPES = new Set(Object.values(POSTING_KINDS));
export const postingKeyFor = (kind, ...parts) => letterIdFor('KLG-', ['posting', kind, ...parts].join(':'));
const isCents = (n) => Number.isSafeInteger(n) && n >= 1 && n <= MAX_POSTING_CENTS;
/** Integer cents of a stored amount; null when it is not a whole number of cents. */
export function centsOf(amount) {
  const cents = typeof amount === 'number' ? Math.round(amount * 100) : NaN;
  return isCents(cents) && Math.abs(amount * 100 - cents) < 1e-6 ? cents : null;
}

export class ReserveLedger {
  constructor({ getDb, hasher, ledger = null, clock = Date.now }) { Object.assign(this, { getDb, hasher, ledger, clock }); }
  subjectOf(operatorId) { return this.hasher.hash('reserve', operatorId); }

  /** The stored legs of a posting, each either absent or exactly the leg this posting writes; anything else is a conflict. */
  async legs({ kind, postingKey, operatorId, amountCents, simulated }) {
    const type = POSTING_KINDS[kind];
    if (!type || !isCents(amountCents) || typeof operatorId !== 'string' || !operatorId) throw new KyaError('posting_invalid', 422);
    const entryId = `LED-${postingKey}`;
    const read = async (side, entryType, accountType) => {
      const r = rowData(await this.getDb().getById('financial_ledger', 'entry_id', `${entryId}-${side}`));
      if (!r) return null;
      const own = r.ledgerEntryGroup === entryId && r.entryType === entryType && r.accountType === accountType && r.transactionType === type && r.sellerId === this.subjectOf(operatorId)
        && r.currency === 'USD' && r.reference === postingKey && centsOf(r.amount) === amountCents && r.metadata?.source === LEDGER_SOURCE && r.metadata.simulated === (simulated === true);
      if (!own) throw new KyaError('posting_conflict', 409);
      return r;
    };
    return { debit: await read('D', 'DEBIT', TRANSACTION_TYPES[type].debit), credit: await read('C', 'CREDIT', TRANSACTION_TYPES[type].credit) };
  }

  /** Posts once. A complete pair is adopted; a half pair is completed (same ids, same timestamp), so a retry never doubles. */
  async post(p) {
    const { debit, credit } = await this.legs(p);
    const entryId = `LED-${p.postingKey}`;
    const done = (status) => ({ status, entryIds: [`${entryId}-D`, `${entryId}-C`] });
    if (debit && credit) return done('exists');
    const kept = debit ?? credit;
    await (this.ledger ??= getLedger()).recordWithId({
      type: POSTING_KINDS[p.kind], sellerId: this.subjectOf(p.operatorId), amount: p.amountCents / 100, currency: 'USD', reference: p.postingKey,
      metadata: { source: LEDGER_SOURCE, postingKind: p.kind, simulated: p.simulated === true }
    }, { entryId, timestamp: kept?.createdAt ?? new Date(this.clock()).toISOString() });
    return done(kept ? 'completed' : 'posted');
  }

  /** Available reserve in cents. Fails closed: a debit always counts, a credit only with its other leg, and any row on the
   *  account that this module did not write stops the caller. */
  async balanceCents(operatorId) {
    const subject = this.subjectOf(operatorId);
    const rows = await queryAllWhere(this.getDb(), 'financial_ledger', "data->>'sellerId' = ?", [subject], r => r.sellerId === subject);
    const sides = new Map();
    for (const r of rows) sides.set(r.ledgerEntryGroup, (sides.get(r.ledgerEntryGroup) ?? 0) + 1);
    let cents = 0;
    for (const r of rows.filter(x => x.accountType === ACCOUNT)) {
      const c = centsOf(r.amount);
      if (c === null || r.currency !== 'USD' || r.metadata?.source !== LEDGER_SOURCE || !TYPES.has(r.transactionType)) throw new KyaError('reserve_unreadable', 409);
      if (r.entryType === 'DEBIT') cents -= c;
      else if (sides.get(r.ledgerEntryGroup) === 2) cents += c;
    }
    return cents;
  }
}
```

**Steps**
- [ ] 1.1 Failing migration tests: twins name the same table and indexes; running twice is harmless; equals the `init-postgres.sql` block; `KYA_TABLES` unchanged; the store drops an unlisted field.
- [ ] 1.2 Failing ledger tests, through the real `FinancialLedger` (mock the factory as `ledger-adapter.test.js` does):
  - `record()` output for every existing type is unchanged in shape;
  - `record()` refuses the three reserve types, and `REVERSAL` with `OPERATOR_RESERVE` as either account; an `entryId` or `timestamp` in its argument is ignored;
  - `reverse()` refuses a reserve posting;
  - `recordWithId` refuses other types, a malformed id and an unreadable time.
- [ ] 1.3 Failing `reserve-ledger` tests:
  - posting twice → `exists`, two rows; a surviving debit or credit alone → `completed` with the surviving `createdAt`;
  - for each compared field (`amount`, `accountType`, `entryType`, `transactionType`, `sellerId`, `reference`, `currency`, `metadata.source`, `metadata.simulated`), a changed value → `posting_conflict` and no write;
  - balance: half deposit counts 0; half recovery counts in full; half reversal counts 0; a foreign row or an amount of 0.001 → `reserve_unreadable`; 2,500 rows are all read; another operator's rows do not count;
  - `centsOf`: 0.29, 1.1, 4.35, 100000 exact; 0.001, 0, −1, NaN, '1', 100000.01 → null.
- [ ] 1.4 Implement; run these, `backend/services/payments`, `backend/services/financial-platform`, `audit-log.test.js`; full suite against the baseline; eslint.
- [ ] 1.5 Commit `feat(kya): migration 033, operator reserve account and idempotent postings (K4 task 1)`.

---

### Task 2: Liability rules and agent evidence

**Files**
- Create: `backend/agents/core/agent-identity/liability.js`, `backend/services/kya/liability/agent-evidence.js`, `backend/agents/core/agent-identity/__tests__/liability.test.js`, `backend/services/kya/__tests__/agent-evidence.test.js`

**Produces**
- `proposeLiability(facts) → { party: 'principal'|'operator'|'platform'|null, rule, codes, version }`. Rules: `accepted_invalid`, `key_compromised`, `outside_mandate`, `accepted_unverified`, `key_compromise_suspected`, `hijack_suspected`, `evidence_inconsistent`, `evidence_missing`, `authorised_purchase`.
- `new AgentEvidence({ stores, verificationOf })` with `forRepresentment({ requestRef, checkoutId, purchase })` and `forLiability({ requestRef, checkoutId, purchase })`; `purchase = { amountCents, currency, counterparty }`.

**`liability.js` [executed]**

```js
// backend/agents/core/agent-identity/liability.js
/** Who should carry the loss of a disputed agent purchase (spec §7, plan K4 rulings 1-3). Pure and deterministic; it only
 *  PROPOSES: a person confirms. Everything unclear proposes nobody (party null), never the principal by default. */
import { INVALID_CODES, UNVERIFIED_CODES, isKnownCode } from './reason-codes.js';

export const LIABILITY_RULES_VERSION = 'kya-liability-v1';
export const LIABILITY_PARTIES = Object.freeze(['principal', 'operator', 'platform']);
/** Refusals that only a genuine agent, signing with its own good key, can cause: it acted outside what its principal signed. */
export const OUTSIDE_MANDATE_CODES = Object.freeze([
  'mandate_expired', 'mandate_revoked', 'mandate_not_yet_valid', 'currency_mismatch', 'over_per_purchase_cap',
  'cumulative_cap_exceeded', 'counterparty_out_of_scope', 'category_out_of_scope'
]);
export const KEY_COMPROMISE = Object.freeze(['none', 'suspected', 'confirmed']);
const INVALID = new Set(INVALID_CODES);
const UNVERIFIED = new Set(UNVERIFIED_CODES);
const OUTSIDE = new Set(OUTSIDE_MANDATE_CODES);

/** e: { found, codes, signatureVerified, mandateSignature: 'valid'|'invalid'|'unavailable', scope: 'in_scope'|'out_of_scope'|
 *  'unavailable'|'inconsistent', keyCompromise, hijackSignal: true | false | null (not known) }. The first rule that applies decides. */
export function proposeLiability(e) {
  const out = (party, rule, codes = []) => Object.freeze({ party, rule, codes: Object.freeze([...new Set(codes)].sort()), version: LIABILITY_RULES_VERSION });
  if (e?.found !== true || !Array.isArray(e.codes) || !e.codes.every(isKnownCode) || typeof e.signatureVerified !== 'boolean'
    || !KEY_COMPROMISE.includes(e.keyCompromise)) return out(null, 'evidence_missing');
  const invalid = e.codes.filter(c => INVALID.has(c));
  const notOutside = invalid.filter(c => !OUTSIDE.has(c));
  if (notOutside.length) return out('platform', 'accepted_invalid', invalid);
  if (invalid.length && !e.signatureVerified) return out('platform', 'accepted_invalid', invalid);
  if (e.keyCompromise === 'confirmed') return out('operator', 'key_compromised', [...invalid, 'key_compromised']);
  if (invalid.length) return out('operator', 'outside_mandate', [...invalid, 'platform_accepted_invalid']);
  const unverified = e.codes.filter(c => UNVERIFIED.has(c));
  if (unverified.length || !e.signatureVerified) return out(null, 'accepted_unverified', unverified);
  if (e.keyCompromise === 'suspected') return out(null, 'key_compromise_suspected');
  if (e.hijackSignal === true) return out(null, 'hijack_suspected');
  if (e.hijackSignal !== false) return out(null, 'evidence_missing');   // nobody looked, or could not look at everything
  if (e.mandateSignature !== 'valid' || e.scope !== 'in_scope') return out(null, 'evidence_inconsistent');
  return out('principal', 'authorised_purchase');
}
```

**`agent-evidence.js` [executed]**

```js
// backend/services/kya/liability/agent-evidence.js
/** What KYA can prove about one agent purchase, re-derived from stored rows on every call (plan K4 ruling 4): the principal's
 *  signature is verified again over the stored mandate, and the scope is read from the signed document, never from the row's
 *  own scope. Two shapes: values for the Payments representment port, and the input of the liability rules. No side effects. */
import { verify } from 'crypto';
import { publicKeyObjectOf } from '../../../agents/core/agent-identity/jwk.js';
import { canonicalMandateBytes, mandateDigest, scopeCodes } from '../../../agents/core/agent-identity/mandate.js';
import { INVALID_CODES, UNVERIFIED_CODES } from '../../../agents/core/agent-identity/reason-codes.js';
import { OUTSIDE_MANDATE_CODES } from '../../../agents/core/agent-identity/liability.js';
import { mandateIdFor } from '../ids.js';
import { REQUEST_ID_RE } from '../constants.js';

const FAILS = new Set([...INVALID_CODES, ...UNVERIFIED_CODES]);
const OUTSIDE = new Set(OUTSIDE_MANDATE_CODES);
/** K2 levels: 1 = unusual intent only, 2 and 3 = the agent read an injected page or bought where a flagged page sent it. */
export const HIJACK_LEVEL_MIN = 2;
const BAD_SIGNATURE = new Set(['signature_invalid', 'keyid_mismatch', 'content_digest_mismatch', 'key_not_found', 'unknown_key']);

/** The mandate document the principal signed, or why there is none. */
export function signedMandate(m, credential) {
  if (!m || !credential?.publicJwk) return { signature: 'unavailable', doc: null };
  try {
    const doc = JSON.parse(m.canonical);
    const ok = mandateIdFor(mandateDigest(doc)) === m.mandateId && doc.agentId === m.agentId && doc.credentialId === credential.credentialId
      && verify(null, canonicalMandateBytes(doc), publicKeyObjectOf(credential.publicJwk), Buffer.from(m.principalSignature, 'base64url'));
    return ok ? { signature: 'valid', doc } : { signature: 'invalid', doc: null };
  } catch { return { signature: 'invalid', doc: null }; }
}

export class AgentEvidence {
  /** verificationOf(checkoutId) -> the K2 verification row or null (then the hijack signal is not known). */
  constructor({ stores, verificationOf = async () => null }) { Object.assign(this, { stores, verificationOf }); }

  /** purchase: { amountCents, currency, counterparty } of the disputed checkout, as Payments stored it. */
  async collect({ requestRef, checkoutId, purchase }) {
    const request = typeof requestRef === 'string' && REQUEST_ID_RE.test(requestRef) ? await this.stores.requests.get(requestRef) : null;
    if (!request) return { found: false, refs: { requestId: null } };
    const [key, mandate, verification] = await Promise.all([
      request.keyId ? this.stores.keys.get(request.keyId) : null, request.mandateId ? this.stores.mandates.get(request.mandateId) : null, this.verificationOf(checkoutId)
    ]);
    // A reference is evidence for its own checkout only (K2 trust resolver: agent_ref_mismatch).
    if (verification && (verification.requestId !== request.requestId || verification.checkoutId !== checkoutId)) return { found: false, refs: { requestId: request.requestId } };
    const level = verification?.hijack?.level;
    const credential = mandate ? await this.stores.credentials.get(mandate.credentialId) : null;
    const codes = [...new Set([...(request.codes ?? []), ...(verification?.codes ?? [])])].sort();
    const failed = codes.filter(c => FAILS.has(c));
    const signed = signedMandate(mandate, credential);
    const reservation = request.reservationId && Object.hasOwn(mandate?.reservations ?? {}, request.reservationId) ? mandate.reservations[request.reservationId] : null;
    let scope = 'unavailable';
    if (failed.some(c => OUTSIDE.has(c))) scope = 'out_of_scope';
    else if (signed.doc && reservation) {
      const { currency, perPurchaseCapCents, cumulativeCapCents, counterparties, categories } = signed.doc;
      const at = Date.parse(reservation.at);
      const m = { ...mandate, status: mandate.revokedAt && Date.parse(mandate.revokedAt) <= at ? 'revoked' : 'active', issuedAt: signed.doc.issuedAt, expiresAt: signed.doc.expiresAt, scope: { currency, perPurchaseCapCents, cumulativeCapCents, ...(counterparties ? { counterparties } : {}), ...(categories ? { categories } : {}) } };
      const same = purchase?.amountCents === reservation.amountCents && purchase.currency === currency && purchase.counterparty === reservation.counterparty;   // what was charged is what was allowed
      scope = same && scopeCodes(m, { ...reservation, agentId: request.agentId, currency, atMs: at }).length === 0 ? 'in_scope' : 'inconsistent';
    }
    const revokedLater = key?.revokedAt && Date.parse(key.revokedAt) >= Date.parse(request.ts);
    const keyCompromise = revokedLater && key.revocationReason === 'key_compromised' ? 'confirmed' : revokedLater && key.revocationReason === 'key_compromise_suspected' ? 'suspected' : 'none';
    return {
      found: Boolean(key), codes, signatureVerified: Boolean(key) && failed.every(c => OUTSIDE.has(c)), signatureFailed: codes.some(c => BAD_SIGNATURE.has(c)),
      mandateSignature: signed.signature, scope, keyCompromise, hijackSignal: level >= HIJACK_LEVEL_MIN ? true : Number.isInteger(level) && verification.hijack.degraded !== true ? false : null, doc: signed.doc, reservationId: request.reservationId ?? null,
      refs: { requestId: request.requestId, operatorId: request.operatorId ?? null, agentId: request.agentId ?? null, mandateId: request.mandateId ?? null, keyRef: request.keyRef ?? null }
    };
  }

  /** The Payments port: one value per AGENT_FACT_KINDS (null: unavailable). Values only: no identifier leaves KYA. */
  async forRepresentment(input) {
    const e = await this.collect(input);
    if (!e.found) return { agent_signature: null, mandate_signature: null, mandate_scope: null, agent_key: null, mandate_cap: null, mandate_expiry: null, agent_requests: null };
    const requests = e.reservationId ? (await this.stores.requests.listWhere('reservationId', e.reservationId)).length : null;
    return {
      agent_signature: e.signatureVerified ? 'verified' : e.signatureFailed ? 'not_verified' : null,
      mandate_signature: e.mandateSignature === 'unavailable' ? null : e.mandateSignature,
      mandate_scope: ['in_scope', 'out_of_scope'].includes(e.scope) ? e.scope : null,
      agent_key: { none: 'good', suspected: 'suspected', confirmed: 'compromised' }[e.keyCompromise],
      mandate_cap: e.doc?.currency === 'USD' ? e.doc.perPurchaseCapCents / 100 : null, mandate_expiry: e.doc ? e.doc.expiresAt.slice(0, 10) : null, agent_requests: requests
    };
  }

  /** dispute: the Payments reader's view ({ checkoutId, requestRef, purchase }). */
  async forLiability({ requestRef, checkoutId, purchase }) {
    const { refs, doc, reservationId, signatureFailed, ...facts } = await this.collect({ requestRef, checkoutId, purchase });
    return { facts, refs };
  }
}
```

**Tests [executed]**

```js
// backend/agents/core/agent-identity/__tests__/liability.test.js
import { describe, it, expect } from 'vitest';
import { proposeLiability } from '../liability.js';

const ok = { found: true, codes: [], signatureVerified: true, mandateSignature: 'valid', scope: 'in_scope', keyCompromise: 'none', hijackSignal: false };
describe('proposeLiability', () => {
  it.each([
    ['clean purchase', {}, 'principal', 'authorised_purchase'],
    ['outside the mandate', { codes: ['over_per_purchase_cap'], scope: 'out_of_scope' }, 'operator', 'outside_mandate'],
    ['revoked mandate', { codes: ['mandate_revoked'] }, 'operator', 'outside_mandate'],
    ['bad signature accepted', { codes: ['signature_invalid'], signatureVerified: false }, 'platform', 'accepted_invalid'],
    ['bad signature and outside the mandate', { codes: ['signature_invalid', 'mandate_expired'], signatureVerified: false }, 'platform', 'accepted_invalid'],
    ['key confirmed compromised', { keyCompromise: 'confirmed' }, 'operator', 'key_compromised'],
    ['key only suspected', { keyCompromise: 'suspected' }, null, 'key_compromise_suspected'],
    ['hijack signal', { hijackSignal: true }, null, 'hijack_suspected'],
    ['signature not checked', { signatureVerified: false }, null, 'accepted_unverified'],
    ['mandate signature unavailable', { mandateSignature: 'unavailable' }, null, 'evidence_inconsistent'],
    ['scope disagrees with the verdict', { scope: 'out_of_scope' }, null, 'evidence_inconsistent'],
    ['unknown code', { codes: ['made_up'] }, null, 'evidence_missing'],
    ['no request found', { found: false }, null, 'evidence_missing'],
    ['a field is missing', { hijackSignal: undefined }, null, 'evidence_missing']
  ])('%s', (_n, change, party, rule) => { expect(proposeLiability({ ...ok, ...change })).toMatchObject({ party, rule }); });
  it('nothing at all proposes nobody', () => { expect(proposeLiability(null).party).toBeNull(); });
});
```

```js
// backend/services/kya/__tests__/agent-evidence.test.js
import { describe, it, expect, beforeEach } from 'vitest';
import { fakeQueryDb } from '../../../evaluation/shared/memory-query-db.js';
import { createKeyedHasher } from '../../../agents/core/agent-identity/hashing.js';
import { signBytes } from '../../../agents/core/agent-identity/signing.js';
import { canonicalMandateBytes } from '../../../agents/core/agent-identity/mandate.js';
import { proposeLiability } from '../../../agents/core/agent-identity/liability.js';
import { testKey } from '../../../agents/core/agent-identity/__tests__/helpers.js';
import { createKyaStores } from '../stores.js';
import { PrincipalService } from '../principals.js';
import { MandateService } from '../mandates.js';
import { AgentEvidence } from '../liability/agent-evidence.js';

const NOW = Date.parse('2026-12-24T12:00:00.000Z');
const iso = (d) => new Date(NOW + d).toISOString();
const hasher = createKeyedHasher('ab'.repeat(32));
const AGENT = { agentId: 'KAG-AAAAAAAAAAAAAAAA', operatorId: 'KOP-AAAAAAAAAAAAAAAA' };
const REQ = 'KRQ-AAAAAAAAAAAAAAAA';
const purchase = { amountCents: 4999, currency: 'USD', counterparty: 'SLR-A1' };
let stores, evidence, mandateId, verification;

beforeEach(async () => {
  const db = fakeQueryDb(); stores = createKyaStores({ getDb: () => db }); verification = { requestId: REQ, checkoutId: 'CHK-1', codes: [], hijack: { level: 0, degraded: false } };
  const principal = testKey('principal-1');
  const { credentialId } = await new PrincipalService({ stores, hasher, clock: () => NOW }).enroll({ principalId: 'BYR-ABCDEFGHIJ', publicJwk: principal.publicJwk });
  const mandates = new MandateService({ stores, hasher, clock: () => NOW });
  const doc = { v: 1, credentialId, agentId: AGENT.agentId, currency: 'USD', perPurchaseCapCents: 10000, cumulativeCapCents: 20000, categories: ['electronics'], issuedAt: iso(-1000), expiresAt: iso(7 * 86400e3), nonce: 'A'.repeat(22) };
  mandateId = (await mandates.submit({ agent: AGENT, body: { mandate: doc, principalSignature: signBytes(principal.privateKey, canonicalMandateBytes(doc)) } })).ref;
  const r = await mandates.reserve({ agent: AGENT, requestId: REQ, body: { mandateId, checkoutRef: 'chk_ref_0001', category: 'electronics', ...purchase } });
  await stores.keys.put({ keyId: 'k1', keyRef: 'KKY-AAAAAAAAAAAAAAAA', status: 'active' });
  await stores.requests.put({ requestId: REQ, ts: iso(0), verdict: 'verified', codes: r.codes, keyId: 'k1', keyRef: 'KKY-AAAAAAAAAAAAAAAA', ...AGENT, mandateId, reservationId: r.reservationId });
  evidence = new AgentEvidence({ stores, verificationOf: async () => verification });
});
const input = (p = {}) => ({ requestRef: REQ, checkoutId: 'CHK-1', purchase: { ...purchase, ...p } });
const facts = () => evidence.forRepresentment(input());
const rule = async (p) => proposeLiability((await evidence.forLiability(input(p))).facts).rule;
const key = async (o) => stores.keys.update({ ...(await stores.keys.get('k1')), ...o });
const mandate = async (o) => stores.mandates.update({ ...(await stores.mandates.get(mandateId)), ...o });

describe('agent evidence', () => {
  it('a clean purchase supports; the values carry no identifier', async () => {
    const f = await facts();
    expect(f).toEqual({ agent_signature: 'verified', mandate_signature: 'valid', mandate_scope: 'in_scope', agent_key: 'good', mandate_cap: 100, mandate_expiry: '2026-12-31', agent_requests: 1 });
    expect(await rule()).toBe('authorised_purchase');
  });
  it('a mandate row edited after signing is not evidence: signature invalid or scope unchanged', async () => {
    const m = await stores.mandates.get(mandateId);
    await mandate({ scope: { ...m.scope, perPurchaseCapCents: 1 } });   // the row's scope is not trusted, the signed document is
    expect((await facts()).mandate_scope).toBe('in_scope');
    await mandate({ canonical: m.canonical.replace('10000', '99999') });
    expect(await facts()).toMatchObject({ mandate_signature: 'invalid', mandate_scope: null, mandate_cap: null });
    expect(await rule()).toBe('evidence_inconsistent');
  });
  it('charged differently from what was reserved: inconsistent', async () => {
    expect(await rule({ amountCents: 5000 })).toBe('evidence_inconsistent'); expect(await rule({ counterparty: 'SLR-B2' })).toBe('evidence_inconsistent');
  });
  it.each([['key_compromised', 1000, 'compromised', 'key_compromised'], ['key_compromise_suspected', 1000, 'suspected', 'key_compromise_suspected'], ['key_retired', 1000, 'good', 'authorised_purchase']])('key revoked later as %s', async (revocationReason, d, value, expected) => {
    await key({ status: 'revoked', revokedAt: iso(d), revocationReason });
    expect((await facts()).agent_key).toBe(value); expect(await rule()).toBe(expected);
  });
  it('mandate revoked after the purchase does not undo it', async () => { await mandate({ status: 'revoked', revokedAt: iso(1000) }); expect(await rule()).toBe('authorised_purchase'); });
  it.each([[2, false, 'hijack_suspected'], [1, false, 'authorised_purchase'], [0, true, 'evidence_missing'], [3, true, 'hijack_suspected']])('hijack level %i, degraded %s', async (level, degraded, expected) => { verification.hijack = { level, degraded }; expect(await rule()).toBe(expected); });
  it('no verification row: nobody looked for a hijack, so nobody is proposed', async () => { verification = null; expect(await rule()).toBe('evidence_missing'); });
  it('a reference taken from another checkout is no evidence', async () => { verification = { ...verification, checkoutId: 'CHK-2' }; expect(await rule()).toBe('evidence_missing'); expect((await facts()).agent_signature).toBeNull(); });
  it('an unknown request or a malformed reference gives nothing', async () => {
    for (const requestRef of ['KRQ-BBBBBBBBBBBBBBBB', 'x', null]) {
      expect(new Set(Object.values(await evidence.forRepresentment({ ...input(), requestRef })))).toEqual(new Set([null]));
      expect(proposeLiability((await evidence.forLiability({ ...input(), requestRef })).facts).rule).toBe('evidence_missing');
    }
  });
});
```

**Steps**
- [ ] 2.1 Add the tests; see them fail.
- [ ] 2.2 Add one more: for every code in `INVALID_CODES` alone (signature verified only if the code is in `OUTSIDE_MANDATE_CODES`) the party is `operator` or `platform`, for every code in `UNVERIFIED_CODES` it is null, and **no** input with a failing code gives `principal`.
- [ ] 2.3 Implement; run `backend/agents/core/agent-identity` and `backend/services/kya` (import boundary and label wall included).
- [ ] 2.4 Commit `feat(kya): liability rules and re-derived agent evidence (K4 task 2)`.

---

### Task 3: Agent evidence in representment

**Files**
- Create: `backend/services/payments/config/dispute-agent-evidence-v1.json`, `backend/services/payments/disputes/agent-dispute-view.js`, `backend/services/payments/__tests__/{agent-representment,agent-dispute-view,agent-evidence-golden}.test.js`, `backend/services/payments/__tests__/fixtures/representment-golden.json`
- Modify: `agents/core/payment-risk/representment.js`, `services/payments/disputes/{evidence,evidence-config,dispute-service,drafter,drafter-prompt,views,boot}.js`, `services/payments/boot.js` (passes `agentEvidence` through)

- [ ] 3.1 **Before any change:** write the golden file with the unmodified code. For the disputes of one Payments plan (seed 9341, fixed clock) and all four categories: facts, manual packet, strength, drafter system and user prompt. Commit it alone, so a reviewer can see that it is older than the change.

**`representment.js`, `evidence-config.js`, `evidence.js` [executed]**

```diff
--- a/backend/agents/core/payment-risk/representment.js
+++ b/backend/agents/core/payment-risk/representment.js
@@ -29,6 +29,13 @@
   prior_undisputed: 'history.priorUndisputedOrders', account_age: 'checkout.accountCreatedAt', delivery: 'fulfilment.delivery', item_class: 'checkout.resaleClass',
   refund_processed: 'losses.refundedUsd', amount: 'checkout.amount', order_date: 'checkout.ts'
 });
+/** Facts about a purchase made by a signed agent (plan K4 ruling 12). They exist only on a dispute whose checkout came through the
+ *  agent ingress and are appended after the 13 kinds above, so a dispute without them keeps its facts, ids, packet and strength. */
+export const AGENT_FACT_KINDS = Object.freeze(['agent_signature', 'mandate_signature', 'mandate_scope', 'agent_key', 'mandate_cap', 'mandate_expiry', 'agent_requests']);
+export const AGENT_FACT_FIELDS = Object.freeze({
+  agent_signature: 'agentRequest.signatureVerified', mandate_signature: 'mandate.principalSignature', mandate_scope: 'mandate.scope~checkout', agent_key: 'agentKey.standing',
+  mandate_cap: 'mandate.scope.perPurchaseCap', mandate_expiry: 'mandate.expiresAt', agent_requests: 'agentRequest.log'
+});
 const section = (heading, kinds, fallback = null) => Object.freeze({ heading, kinds: Object.freeze(kinds), fallback });
 const HISTORY = ['device_continuity', 'shipping_continuity', 'prior_undisputed', 'account_age'];
 const ORDER = ['amount', 'order_date', 'item_class'];
@@ -38,13 +45,23 @@
   not_as_described: Object.freeze([section('Order', ['item_class', 'amount', 'order_date']), section('Account history', ['prior_undisputed', 'device_continuity'])]),
   credit_not_processed: Object.freeze([section('Refund', ['refund_processed']), section('Order', ['amount', 'order_date'])])
 });
+const AGENT_SECTION = section('Agent authorization', AGENT_FACT_KINDS);
+const isAgentFact = (f) => AGENT_FACT_KINDS.includes(f?.kind);
+/** The template of a dispute: agent facts add one section to a fraud packet; every other packet is as before. */
+export function templateFor(category, facts) {
+  const tpl = CATEGORY_TEMPLATES[category];
+  return tpl && category === 'fraud' && (facts || []).some(isAgentFact) ? [tpl[0], AGENT_SECTION, ...tpl.slice(1)] : tpl;
+}
 export const PACKET_LIMITS = Object.freeze({ sections: 6, claims: 8, text: 300, heading: 80, cites: 6 });
 /** Topic stems (ruling I4). A rule fires on a claim (or a heading) and needs a cited, available fact of one of its kinds. */
 export const TOPIC_RULES = Object.freeze([
   { re: /3-?D[ -]?S(?:ecure)?\b|\bauthenticat\w*/i, kinds: ['three_ds'], code: 'unsupported_authentication_claim' },
   { re: /\bc(?:vv|vc)2?\b|\bsecurity codes?\b/i, kinds: ['cvv_result'], code: 'unsupported_cvv_claim' },
   { re: /\bavs\b|\bbilling (?:address\w*|country)\b|\baddress verification\b|\bzip\w*|\bpostal\w*|\bpostcode\w*/i, kinds: ['avs_country'], code: 'unsupported_avs_claim' },
-  { re: /\bdeliver\w*|\bship(?!ping address)\w*|\btrack\w*|\bcarrier\w*|\bsignature\w*|\breceipt\w*/i, kinds: ['delivery'], code: 'unsupported_delivery_claim' },
+  { re: /\bdeliver\w*|\bship(?!ping address)\w*|\btrack\w*|\bcarrier\w*|\breceipt\w*/i, kinds: ['delivery'], code: 'unsupported_delivery_claim' },
+  { re: /\bsignature\w*/i, kinds: ['delivery', 'agent_signature', 'mandate_signature'], code: 'unsupported_delivery_claim' },
+  { re: /\bmandate\w*/i, kinds: ['mandate_signature', 'mandate_scope', 'mandate_cap', 'mandate_expiry'], code: 'unsupported_mandate_claim' },
+  { re: /\b(?:agent|agent's|agents) (?:key|request|signature)s?\b|\bsigned (?:agent )?requests?\b|\b(?:shopping|software|ai) agents?\b/i, kinds: ['agent_signature', 'agent_key', 'agent_requests'], code: 'unsupported_agent_claim' },
   { re: /\brefund\w*/i, kinds: ['refund_processed'], code: 'unsupported_refund_claim' },
   { re: /\bliabilit\w*/i, kinds: ['liability_shift'], code: 'unsupported_liability_claim' },
   { re: /\bdevice\w*/i, kinds: ['device_continuity'], code: 'unsupported_device_claim' },
@@ -57,20 +74,27 @@
   three_ds: THREE_DS_OUTCOMES, liability_shift: Object.freeze(['true', 'false']), cvv_result: Object.freeze(['match']),
   avs_country: Object.freeze(['match', 'mismatch']), delivery: Object.freeze(['digital_goods'])
 });
-const VALUE_KIND_CODE = Object.freeze({ three_ds: 'unsupported_authentication_claim', liability_shift: 'unsupported_liability_claim', cvv_result: 'unsupported_cvv_claim', avs_country: 'unsupported_avs_claim', delivery: 'unsupported_delivery_claim' });
+export const AGENT_VALUE_PHRASE_KINDS = Object.freeze({
+  agent_signature: Object.freeze(['verified', 'not_verified']), mandate_signature: Object.freeze(['valid', 'invalid']),
+  mandate_scope: Object.freeze(['in_scope', 'out_of_scope']), agent_key: Object.freeze(['good', 'suspected', 'compromised'])
+});
+const VALUE_KIND_CODE = Object.freeze({
+  agent_signature: 'unsupported_agent_claim', mandate_signature: 'unsupported_mandate_claim', mandate_scope: 'unsupported_mandate_claim', agent_key: 'unsupported_agent_claim',
+  three_ds: 'unsupported_authentication_claim', liability_shift: 'unsupported_liability_claim', cvv_result: 'unsupported_cvv_claim', avs_country: 'unsupported_avs_claim', delivery: 'unsupported_delivery_claim' });
 const IPV6 = String.raw`\b(?:[0-9a-f]{1,4}:){2,7}[0-9a-f]{1,4}\b|::[0-9a-f]{1,4}\b`;
-export const IDENTITY_TEXT_RE = /\b(?:CHK|BYR|SLR|PSIM|PDS|PDR|PDE|PEV|PLS|PLG|PCE|PIE|PAC|PHD|CASE)-|RE-PAY|ctok_|cfp_|adr_|dvk_|ipk_|@|\b\d{1,3}(?:\.\d{1,3}){3}\b|\b(?:[0-9a-f]{1,4}:){2,7}[0-9a-f]{1,4}\b|::[0-9a-f]{1,4}\b/i;
+export const IDENTITY_TEXT_RE = /\b(?:CHK|BYR|SLR|PSIM|PDS|PDR|PDE|PEV|PLS|PLG|PCE|PIE|PAC|PHD|CASE|KOP|KAG|KKY|KPC|KMD|KRQ|KRS|KEV|KVR|KBV|KFM|KRE|KLB|KLG|KSIM)-|RE-PAY|ctok_|cfp_|adr_|dvk_|ipk_|k(?:pr|ln|rg|dm|nc|ip|kh|rv|in|dv|ds|ir|pm|cp)_|@|\b\d{1,3}(?:\.\d{1,3}){3}\b|\b(?:[0-9a-f]{1,4}:){2,7}[0-9a-f]{1,4}\b|::[0-9a-f]{1,4}\b/i;
 /** Redaction for stored drafts: the WHOLE identifier token (prefix and body), e-mail address, IP address and PAN-like run. */
 const REDACT_RE = new RegExp([
-  String.raw`\b(?:CHK|BYR|SLR|PSIM|PDS|PDR|PDE|PEV|PLS|PLG|PCE|PIE|PAC|PHD|CASE)-[A-Za-z0-9-]*`, String.raw`RE-PAY[A-Za-z0-9-]*`,
-  String.raw`\b(?:ctok|cfp|adr|dvk|ipk)_\w*`, String.raw`[\w.+-]*@[\w-]*(?:\.[\w-]+)*`, String.raw`\b\d{1,3}(?:\.\d{1,3}){3}\b`, IPV6, PAN_RUN_RE.source
+  String.raw`\b(?:CHK|BYR|SLR|PSIM|PDS|PDR|PDE|PEV|PLS|PLG|PCE|PIE|PAC|PHD|CASE|KOP|KAG|KKY|KPC|KMD|KRQ|KRS|KEV|KVR|KBV|KFM|KRE|KLB|KLG|KSIM)-[A-Za-z0-9-]*`, String.raw`RE-PAY[A-Za-z0-9-]*`,
+  String.raw`\b(?:ctok|cfp|adr|dvk|ipk|k(?:pr|ln|rg|dm|nc|ip|kh|rv|in|dv|ds|ir|pm|cp))_\w*`, String.raw`[\w.+-]*@[\w-]*(?:\.[\w-]+)*`, String.raw`\b\d{1,3}(?:\.\d{1,3}){3}\b`, IPV6, PAN_RUN_RE.source
 ].join('|'), 'gi');
 
 /** Manual sentence around the cited value's first phrase (the phrase itself comes from the committed table). */
 const cap = (p) => p.charAt(0).toUpperCase() + p.slice(1);
 const MANUAL_FORMAT = Object.freeze({
   three_ds: (p) => `3-D Secure result: ${p}.`, liability_shift: (p) => `${cap(p)}.`, cvv_result: (p) => `${cap(p)}.`,
-  avs_country: (p) => `AVS (country level): ${p}.`, delivery: (p) => `${cap(p)}: delivered electronically, no physical delivery.`
+  avs_country: (p) => `AVS (country level): ${p}.`, delivery: (p) => `${cap(p)}: delivered electronically, no physical delivery.`,
+  agent_signature: (p) => `${cap(p)}.`, mandate_signature: (p) => `${cap(p)}.`, mandate_scope: (p) => `${cap(p)}.`, agent_key: (p) => `${cap(p)}.`
 });
 const valueKey = (v) => String(v);
 const count = (n, one, many) => `${n} ${n === 1 ? one : many}`;
@@ -90,18 +114,23 @@
     case 'item_class': return `Item category: ${f.value}.`;
     case 'refund_processed': return `Refund already processed: ${money(f.value)}.`;
     case 'amount': return `Order amount: ${money(f.value)}.`;
+    case 'mandate_cap': return `Mandate limit per purchase: ${money(f.value)}.`;
+    case 'mandate_expiry': return `Mandate valid until: ${f.value}.`;
+    case 'agent_requests': return `Signed requests logged for this purchase: ${f.value}.`;
     case 'order_date': return `Order date: ${f.value}.`;
     default: return null;
   }
 }
 
+/** Agent facts without their phrases would skip the value check: refused like a missing table. */
+const lacksPhrases = (facts, phrases) => !isObj(phrases) || (facts || []).some(f => Object.hasOwn(AGENT_VALUE_PHRASE_KINDS, f?.kind) && !Object.hasOwn(phrases, f.kind));
 const phrasesRequired = () => Object.assign(new Error('value_phrases_required'), { code: 'value_phrases_required' });
 
 /** The deterministic packet: one available fact per claim, in the category template's order. A heading whose topic the
  *  section's cited facts do not support (e.g. no 3-D Secure result) falls back to the template's neutral heading. */
 export function manualPacket(facts, category, { phrases } = {}) {
-  if (!isObj(phrases)) throw phrasesRequired();
-  const tpl = CATEGORY_TEMPLATES[category];
+  if (lacksPhrases(facts, phrases)) throw phrasesRequired();
+  const tpl = templateFor(category, facts);
   if (!tpl) throw Object.assign(new Error('unknown_category'), { code: 'unknown_category' });
   const byKind = new Map(facts.map(f => [f.kind, f]));
   const sections = tpl.map(s => {
@@ -167,7 +196,7 @@
 }
 
 export function checkPacket(packet, facts, { phrases } = {}) {
-  if (!isObj(phrases)) throw phrasesRequired();
+  if (lacksPhrases(facts, phrases)) throw phrasesRequired();
   const byId = new Map((facts || []).map(f => [f.id, f]));
   const codes = new Set();
   const claims = [];
@@ -224,6 +253,18 @@
   }
 }
 
+/** What the agent facts say about who authorised the purchase: `supports` only when all four hold, `contradicts` when any one is
+ *  known to fail, else `incomplete`. Never part of evidenceStrength (plan K4 ruling 13). */
+const AGENT_SUPPORT = Object.freeze({ agent_signature: 'verified', mandate_signature: 'valid', mandate_scope: 'in_scope', agent_key: 'good' });
+const AGENT_AGAINST = Object.freeze({ agent_signature: ['not_verified'], mandate_signature: ['invalid'], mandate_scope: ['out_of_scope'], agent_key: ['compromised'] });
+export function agentEvidenceVerdict(facts, citedIds = null) {
+  const cited = citedIds && new Set(citedIds);
+  const value = new Map((facts || []).filter(f => f.available === true && (!cited || cited.has(f.id))).map(f => [f.kind, f.value]));
+  const kinds = Object.keys(AGENT_SUPPORT);
+  if (kinds.some(k => AGENT_AGAINST[k].includes(value.get(k)))) return 'contradicts';
+  return kinds.every(k => value.get(k) === AGENT_SUPPORT[k]) ? 'supports' : 'incomplete';
+}
+
 export function evidenceStrength({ facts, citedIds, category, weights }) {
   const w = weights?.[category];
   if (!w) return 0;
@@ -265,12 +306,12 @@
 /** The committed value-phrase table (ruling I3): exactly the enum / boolean kinds, every value of VALUE_PHRASE_KINDS
  *  covered (extra values, e.g. a CVV mismatch, allowed), phrases printable ASCII without digits, no phrase of one value
  *  inside a phrase of another value of the same kind, and each value's manual sentence free of other values' phrases. */
-export function validateValuePhrases(table) {
+export function validateValuePhrases(table, kinds = VALUE_PHRASE_KINDS) {
   const fail = (m) => { throw Object.assign(new Error(`value phrases invalid: ${m}`), { code: 'value_phrases_invalid' }); };
   if (!isObj(table)) fail('shape');
-  if (Object.keys(table).sort().join() !== Object.keys(VALUE_PHRASE_KINDS).sort().join()) fail('kinds');
+  if (Object.keys(table).sort().join() !== Object.keys(kinds).sort().join()) fail('kinds');
   const out = {};
-  for (const [kind, required] of Object.entries(VALUE_PHRASE_KINDS)) {
+  for (const [kind, required] of Object.entries(kinds)) {
     const t = table[kind];
     if (!isObj(t)) fail(kind);
     const values = Object.keys(t).filter(v => t[v] !== undefined);
--- a/backend/services/payments/disputes/evidence.js
+++ b/backend/services/payments/disputes/evidence.js
@@ -7,13 +7,13 @@
  * outcomes, countries compared, amounts and a date; an unavailable fact carries no value it never observed (null; delivery
  * proof for physical goods is the named value 'unavailable'). Assembly is idempotent per dispute (one evidence row).
  */
-import { FACT_KINDS, FACT_FIELDS, manualPacket, checkPacket, evidenceStrength, citedFactIds } from '../../../agents/core/payment-risk/representment.js';
+import { FACT_KINDS, FACT_FIELDS, AGENT_FACT_KINDS, AGENT_FACT_FIELDS, manualPacket, checkPacket, evidenceStrength, citedFactIds } from '../../../agents/core/payment-risk/representment.js';
 import { accountAgeDays } from '../../../agents/core/payment-risk/features.js';
 import { usdOf } from '../../../agents/core/payment-risk/actions.js';
 import { CheckoutStore } from '../stores.js';
 import { DisputeStore, EvidenceStore, LossStore } from './stores.js';
 import { evidenceIdFor } from './ids.js';
-import { EVIDENCE_WEIGHTS, EVIDENCE_WEIGHTS_VERSION, EVIDENCE_PHRASES } from './evidence-config.js';
+import { EVIDENCE_WEIGHTS, EVIDENCE_WEIGHTS_VERSION, phrasesFor } from './evidence-config.js';
 
 export const EVIDENCE_VERSION = 'pay-dispute-evidence-v1';
 export const HISTORY_DAYS = 180;
@@ -43,9 +43,15 @@
   return FACT_KINDS.map((kind, i) => ({ id: `F${i + 1}`, kind, field: FACT_FIELDS[kind], value: values[kind].value, available: values[kind].available }));
 }
 
+/** F14-F20, only for a checkout that came through the agent ingress. `agent` holds one value per AGENT_FACT_KINDS (null: unavailable). */
+export const buildAgentFacts = (agent) => (agent ? AGENT_FACT_KINDS.map((kind, i) => {
+  const value = agent[kind] ?? null;
+  return { id: `F${FACT_KINDS.length + 1 + i}`, kind, field: AGENT_FACT_FIELDS[kind], value, available: value !== null };
+}) : []);
+
 export class EvidenceBuilder {
-  constructor({ getDb, weights = EVIDENCE_WEIGHTS, phrases = EVIDENCE_PHRASES, clock = Date.now }) {
-    Object.assign(this, { getDb, weights, phrases, clock });
+  constructor({ getDb, weights = EVIDENCE_WEIGHTS, phrases = null, agentEvidence = null, clock = Date.now }) {
+    Object.assign(this, { getDb, weights, phrases, agentEvidence, clock });
     this.checkouts = new CheckoutStore({ getDb });
     this.disputes = new DisputeStore({ getDb });
     this.evidenceStore = new EvidenceStore({ getDb });
@@ -60,7 +66,17 @@
     const approvedIds = prior.filter(r => r.issuer?.decision === 'approved').map(r => r.checkoutId);
     const disputedIds = new Set((await this.disputes.listByCheckouts(approvedIds)).map(d => d.checkoutId));
     const refundedCents = (await this.losses.listByCheckout(checkout.checkoutId)).filter(l => l.source === 'refund' && l.posting?.status === 'posted').reduce((s, l) => s + (l.amountCents || 0), 0);
-    return buildFacts({ checkout, prior, disputedIds, refundedCents });
+    const facts = buildFacts({ checkout, prior, disputedIds, refundedCents });
+    // A checkout without agentRequestRef never reaches the port. A port that throws stops this assembly (the P3 sweep retries it):
+    // one evidence row is written per dispute, so a transient failure must not freeze a packet without the agent facts.
+    if (!checkout.agentRequestRef || typeof this.agentEvidence !== 'function') return facts;
+    let agent;
+    try { agent = await this.agentEvidence({ requestRef: checkout.agentRequestRef, checkoutId: checkout.checkoutId, purchase: { amountCents: Math.round(checkout.amount * 100), currency: checkout.currency, counterparty: checkout.merchantId } }); } catch (err) {
+      const [opened, due] = [Date.parse(dispute.openedAt), Date.parse(dispute.dueAt)];
+      if (!(this.clock() >= opened + (due - opened) / 4)) throw err;   // keep trying for a quarter of the response window, then state them as unavailable
+      agent = {};
+    }
+    return [...facts, ...buildAgentFacts(agent)];
   }
 
   async assemble({ dispute }) {
@@ -68,8 +84,8 @@
     const existing = await this.evidenceStore.get(evidenceId);
     if (existing) return existing;
     const facts = await this.gather({ dispute });
-    const packet = manualPacket(facts, dispute.reasonCategory, { phrases: this.phrases });
-    if (!checkPacket(packet, facts, { phrases: this.phrases }).ok) throw Object.assign(new Error('manual_packet_invalid'), { code: 'manual_packet_invalid' });
+    const packet = manualPacket(facts, dispute.reasonCategory, { phrases: this.phrases ?? phrasesFor(facts) });
+    if (!checkPacket(packet, facts, { phrases: this.phrases ?? phrasesFor(facts) }).ok) throw Object.assign(new Error('manual_packet_invalid'), { code: 'manual_packet_invalid' });
     const now = new Date(this.clock()).toISOString();
     const row = {
       evidenceId, disputeId: dispute.disputeId, runId: dispute.runId ?? null, simulated: dispute.simulated === true, version: EVIDENCE_VERSION, weightsVersion: EVIDENCE_WEIGHTS_VERSION,
--- a/backend/services/payments/disputes/evidence-config.js
+++ b/backend/services/payments/disputes/evidence-config.js
@@ -1,11 +1,16 @@
 // backend/services/payments/disputes/evidence-config.js — the committed evidence weights and value phrases (plan P3 Task 7;
 // fix round 1 ruling I3), both validated at load: a bad file stops the module, never a silently weaker check.
 import { readFileSync } from 'fs';
-import { validateEvidenceWeights, validateValuePhrases } from '../../../agents/core/payment-risk/representment.js';
+import { validateEvidenceWeights, validateValuePhrases, AGENT_VALUE_PHRASE_KINDS, AGENT_FACT_KINDS } from '../../../agents/core/payment-risk/representment.js';
 
 const RAW = JSON.parse(readFileSync(new URL('../config/dispute-evidence-v1.json', import.meta.url), 'utf8'));
+const AGENT = JSON.parse(readFileSync(new URL('../config/dispute-agent-evidence-v1.json', import.meta.url), 'utf8'));
 const CFG = validateEvidenceWeights(RAW);
 export const EVIDENCE_WEIGHTS_VERSION = CFG.version;
 export const EVIDENCE_WEIGHTS = CFG.weights;
 /** Pass as `{ phrases: EVIDENCE_PHRASES }` to checkPacket / manualPacket (required: the check fails closed without it). */
+export const AGENT_EVIDENCE_VERSION = AGENT.version;
 export const EVIDENCE_PHRASES = validateValuePhrases(RAW.phrases);
+const WITH_AGENT = Object.freeze({ ...EVIDENCE_PHRASES, ...validateValuePhrases(AGENT.phrases, AGENT_VALUE_PHRASE_KINDS) });
+/** The phrase table of a dispute's facts: the agent phrases join only when it has agent facts. */
+export const phrasesFor = (facts) => ((facts || []).some(f => AGENT_FACT_KINDS.includes(f?.kind)) ? WITH_AGENT : EVIDENCE_PHRASES);
```

**`config/dispute-agent-evidence-v1.json` [executed]**

```json
{
  "version": "dispute-agent-evidence-v1",
  "phrases": {
    "agent_signature": {
      "verified": [
        "the agent's request signature was verified",
        "verified agent signature"
      ],
      "not_verified": [
        "the agent's request signature was not verified",
        "unverified agent signature"
      ]
    },
    "mandate_signature": {
      "valid": [
        "the mandate carries the account holder's valid signature",
        "mandate signature is valid"
      ],
      "invalid": [
        "the mandate signature does not check out",
        "mandate signature is invalid"
      ]
    },
    "mandate_scope": {
      "in_scope": [
        "the purchase was within the mandate",
        "inside the mandate's limits"
      ],
      "out_of_scope": [
        "the purchase was outside the mandate",
        "exceeded the mandate"
      ]
    },
    "agent_key": {
      "good": [
        "the agent key was in good standing",
        "no compromise of the agent key is recorded"
      ],
      "suspected": [
        "compromise of the agent key is suspected"
      ],
      "compromised": [
        "the agent key was later reported compromised",
        "a compromised agent key"
      ]
    }
  }
}
```

**Other changes**
- Every `checkPacket` call that used `EVIDENCE_PHRASES` uses `phrasesFor(facts)`: `dispute-service.js` (`applyDraftResult`, `_checked`), `views.js`, `drafter.js` (its `phrases` default becomes null → `phrasesFor(item.job.facts)`). `checkPacket` throws when agent facts meet the base table, so a missed call fails instead of skipping the check.
- `drafter-prompt.js`: sections from `templateFor(category, facts)`, phrases from `phrasesFor(facts)`. Three topic lines are added only when agent facts exist: `"mandate"` → the four mandate kinds; `"agent key / request / signature", "signed request"` → `agent_signature, agent_key or agent_requests`; `"signature"` → also `agent_signature or mandate_signature`. The date rule then names `mandate_expiry` too.
- `dispute-service.js`:
  - when a dispute is opened on a checkout with `agentRequestRef`, its row gets `agentPurchase: true`; other rows get no new key;
  - `submit`, before the transition: for an agent dispute with cited agent facts, call `evidence.agentFactsNow({ dispute })` (new method: the F14–F20 part of `gather`) and compare `value` and `available` of the cited ids; any difference → `DisputeError('agent_evidence_changed', 409, { codes: <kinds> })`; port failure → 503 `agent_evidence_unavailable`. Nothing is written in either case.
- `views.js`: `evidence.agentVerdict` = `agentEvidenceVerdict(facts)`, present only with agent facts.

**`agent-dispute-view.js`** — the only thing KYA sees of Payments; plain data, read-only:

```js
/** Read-only view of disputes on agent purchases, handed to KYA by the gateway (plan K4). In process only: `purchase.counterparty`
 *  never leaves through a route. */
export function createAgentDisputeReader({ getDb }) {
  const disputes = new DisputeStore({ getDb });
  const checkouts = new CheckoutStore({ getDb });
  const losses = new LossStore({ getDb });
  async function view(d) {
    const c = d?.agentPurchase === true ? await checkouts.get(d.checkoutId) : null;
    if (!c?.agentRequestRef) return null;
    const own = (await losses.listByCheckout(d.checkoutId)).filter(l => l.disputeId === d.disputeId);
    const l = own.length === 1 ? own[0] : null;   // two losses for one dispute: nothing to rely on
    return {
      disputeId: d.disputeId, checkoutId: d.checkoutId, requestRef: c.agentRequestRef, reasonCategory: d.reasonCategory,
      purchase: { amountCents: Math.round(c.amount * 100), currency: c.currency, counterparty: c.merchantId },
      state: d.state, settled: d.followUpsDone === true, attention: d.attention ?? null, amountCents: d.amountCents, currency: 'USD',
      loss: l ? { lossId: l.lossId, amountCents: l.amountCents, posted: l.posting?.status === 'posted' } : null,
      runId: d.runId ?? null, simulated: d.simulated === true
    };
  }
  return {
    get: async (disputeId) => view(await disputes.get(disputeId)),
    listAgentDisputes: async () => (await Promise.all((await disputes.listAgentPurchases()).map(view))).filter(Boolean)
  };
}
```

`DisputeStore.listAgentPurchases()`: `queryAllWhere(db, 'pay_disputes', "data->>'agentPurchase' = ?", ['true'], r => r.agentPurchase === true, 1000)`. In `listAgentDisputes` run at most 8 views at a time.

**Tests [executed]** — `agent-representment.test.js`:

```js
import { describe, it, expect } from 'vitest';
import { checkPacket, manualPacket, evidenceStrength, agentEvidenceVerdict, sanitizePacket, AGENT_FACT_KINDS } from '../../../agents/core/payment-risk/representment.js';
import { buildFacts, buildAgentFacts } from '../disputes/evidence.js';
import { EVIDENCE_PHRASES, phrasesFor, EVIDENCE_WEIGHTS as weights } from '../disputes/evidence-config.js';

const phrases = phrasesFor([{ kind: 'agent_key' }]);
const checkout = { checkoutId: 'CHK-1', ts: '2026-12-20T10:00:00.000Z', accountCreatedAt: '2026-01-01T00:00:00.000Z', amount: 49.99, resaleClass: 'digital', billingCountry: 'US', cardCountry: 'US', issuer: { decision: 'approved', responseCode: '00', threeDS: 'frictionless', liabilityShift: false } };
const base = buildFacts({ checkout, prior: [], disputedIds: new Set(), refundedCents: 0 });
const GOOD = { agent_signature: 'verified', mandate_signature: 'valid', mandate_scope: 'in_scope', agent_key: 'good', mandate_cap: 100, mandate_expiry: '2027-01-15', agent_requests: 1 };
const withAgent = (change = {}) => [...base, ...buildAgentFacts({ ...GOOD, ...change })];
const one = (text, cites, facts = withAgent()) => checkPacket({ sections: [{ heading: 'Evidence', claims: [{ text, cites }] }] }, facts, { phrases }).codes;
const id = Object.fromEntries(AGENT_FACT_KINDS.map((k, i) => [k, `F${14 + i}`]));

describe('agent facts in representment', () => {
  it('the manual packet states every agent fact and passes the check, for every value', () => {
    for (const change of [{}, { agent_signature: 'not_verified' }, { mandate_signature: 'invalid' }, { mandate_scope: 'out_of_scope' }, { agent_key: 'compromised' }, { agent_key: 'suspected' }, { mandate_cap: null, mandate_expiry: null }]) {
      const facts = withAgent(change); const packet = manualPacket(facts, 'fraud', { phrases });
      expect(checkPacket(packet, facts, { phrases }).codes).toEqual([]);
      expect(packet.sections.map(s => s.heading)).toContain('Agent authorization');
    }
  });
  it('without agent facts nothing changes: 13 facts, no agent section', () => {
    expect([...base, ...buildAgentFacts(null)]).toEqual(base);
    expect(manualPacket(base, 'fraud', { phrases: phrasesFor(base) }).sections.map(s => s.heading)).toEqual(['Cardholder authentication', 'Account history', 'Order']);
  });
  it('fails closed when agent facts are checked with the base phrase table', () => {
    expect(phrasesFor(base)).toBe(EVIDENCE_PHRASES);
    expect(() => manualPacket(withAgent(), 'fraud', { phrases: EVIDENCE_PHRASES })).toThrow('value_phrases_required');
    expect(() => checkPacket({ sections: [] }, withAgent(), { phrases: EVIDENCE_PHRASES })).toThrow('value_phrases_required');
  });
  it('agent facts never change the strength the simulated issuer uses', () => {
    const ids = (f) => f.map(x => x.id);
    for (const category of Object.keys(weights)) expect(evidenceStrength({ facts: withAgent(), citedIds: ids(withAgent()), category, weights })).toBe(evidenceStrength({ facts: base, citedIds: ids(base), category, weights }));
  });
  it.each([
    ['The purchase was within the mandate.', [id.mandate_scope], []],
    ['The purchase was within the mandate.', ['F12'], ['unsupported_mandate_claim']],
    ['The mandate limit was $100.00.', [id.mandate_cap], []],
    ['The mandate limit was $500.00.', [id.mandate_cap], ['invented_number']],
    ['The mandate allows this.', ['F12'], ['unsupported_mandate_claim']],
    ['The carrier has a delivery signature.', [id.mandate_signature], ['contradicts_fact', 'unsupported_delivery_claim']],
    ['Verified agent signature.', [id.agent_signature], []],
    ['The agent key was fine.', ['F12'], ['unsupported_agent_claim']],
    ['Mandate valid until: 2028-01-15.', [id.mandate_expiry], ['invented_number']],
    ['Verified agent signature, request KRQ-ABCDEFGHIJKLMNOP.', [id.agent_signature], ['identity_in_text']]
  ])('%s %j', (text, cites, codes) => { expect(one(text, cites)).toEqual(codes); });
  it('a value that is not the stored one contradicts the fact', () => { expect(one('The purchase was within the mandate.', [id.mandate_scope], withAgent({ mandate_scope: 'out_of_scope' }))).toContain('contradicts_fact'); });
  it('an unavailable agent fact cannot be cited', () => { expect(one('Verified agent signature.', [id.agent_signature], withAgent({ agent_signature: null }))).toContain('cites_unavailable_fact'); });
  it('verdict: supports needs all four; one failure contradicts; a gap is incomplete; an uncited fact does not count', () => {
    expect(agentEvidenceVerdict(withAgent())).toBe('supports');
    expect(agentEvidenceVerdict(withAgent({ mandate_scope: 'out_of_scope', agent_signature: null }))).toBe('contradicts');
    expect(agentEvidenceVerdict(withAgent({ agent_key: 'suspected' }))).toBe('incomplete');
    expect(agentEvidenceVerdict(withAgent(), ['F1'])).toBe('incomplete'); expect(agentEvidenceVerdict(base)).toBe('incomplete');
  });
  it('identifiers are redacted from stored drafts', () => {
    const out = JSON.stringify(sanitizePacket({ sections: [{ heading: 'x', claims: [{ text: 'KMD-ABCDEFGHIJKLMNOP kpr_abcdefghijklmnopabcdefghijklmnop KOP-ABCDEFGHIJKLMNOP', cites: ['F14'] }] }] }));
    expect(out).not.toMatch(/KMD-|kpr_|KOP-/);
  });
});
```

**Steps**
- [ ] 3.2 Add the test above, and failing tests for:
  - golden file unchanged; a checkout without a ref never calls the port;
  - port throws early → `assemble` fails, no evidence row, retried; after a quarter of the window → seven unavailable facts; port returns null → 13 facts;
  - drafter: a draft with an unsupported mandate claim is rejected; the prompt of an agent dispute contains no identifier (`K..-`, `k.._`, `CHK-`, `BYR-`, `SLR-`);
  - submit: a cited fact changed (key now compromised) → 409 and no state change; the same fact uncited → accepted; port down → 503; non-agent submit never calls the port;
  - reader: received, open, won, lost with and without a posted loss, two losses, non-agent dispute → null;
  - the strength and decision of the simulated issuer are the same with and without the agent facts cited.
- [ ] 3.3 Implement; run `backend/agents/core/payment-risk backend/services/payments backend/evaluation/payments`; full suite; eslint.
- [ ] 3.4 Commit `feat(payments): agent mandate and signature evidence in representment (K4 task 3)`.

---

### Task 4: Liability service, API, wiring, cleanup

**Files**
- Create: `backend/services/kya/liability/{service,views,boot}.js`, `backend/services/kya/__tests__/{liability-money,liability-api,liability-boot,liability-cleanup}.test.js`
- Modify: `services/kya/{services,boot,api,analyst-api,status-view,risk-events}.js`, `services/kya/simulator/cleanup.js`, `gateway/server.js`, `gateway/__tests__/gateway-wiring.test.js`

**`service.js` [executed]**

```js
// backend/services/kya/liability/service.js
import { createHash } from 'crypto';
import { canonicalJson } from '../../../agents/core/safety/governance/canonical-json.js';
import { notifyAudit } from '../../../agents/core/safety/governance/notify.js';
import { LIABILITY_PARTIES, proposeLiability } from '../../../agents/core/agent-identity/liability.js';
import { letterIdFor } from '../../../agents/core/agent-identity/ids.js';
import { reviewerIdOf } from '../approvals.js';
import { createKeyedLock } from '../keyed-lock.js';
import { KyaError } from '../registry.js';
import { CLIENT_REF_RE } from '../ids.js';
import { KYA_AUDIT_TYPES, OPERATOR_ID_RE, SECOND_REVIEW_TTL_MS } from '../constants.js';
import { centsOf, postingKeyFor } from './reserve-ledger.js';

export const CONFIRM_REASONS = Object.freeze(['evidence_reviewed', 'override_documented']);
export const REVERSAL_REASONS = Object.freeze(['dispute_reopened', 'assigned_in_error', 'appeal_upheld', 'loss_basis_gone']);
export const REOPEN_REASONS = Object.freeze(['new_evidence', 'assigned_in_error', 'recovery_reversed']);
const HISTORY_MAX = 50;
const refuse = (code, status = 409) => { throw new KyaError(code, status); };
export const liabilityIdFor = (disputeId) => letterIdFor('KLB-', `liability:${disputeId}`);
const digestOf = (evidence) => createHash('sha256').update(canonicalJson(evidence)).digest('hex').slice(0, 32);

export class LiabilityService {
  /** evidence.forLiability(dispute) -> { facts, refs }; disputes.get(id) / .listAgentDisputes(): the injected Payments reader. */
  constructor({ store, operators, evidence, disputes, ledger, riskEvents = null, getAudit = () => null, clock = Date.now }) {
    Object.assign(this, { store, operators, evidence, disputes, ledger, riskEvents, getAudit, clock });
    this.withLock = createKeyedLock();   // lock order, everywhere: liability -> reserve; never the reverse
    this.stats = { proposed: 0, confirmed: 0, recovered: 0, reversed: 0, adopted: 0, attention: 0, sweepFailed: 0 };
  }

  _now() { return new Date(this.clock()).toISOString(); }
  _reviewer(reviewer, reasonCode, allowed) {
    const id = reviewerIdOf(reviewer);
    if (!id) refuse('reviewer_required', 401);
    if (allowed && !allowed.includes(reasonCode)) refuse('invalid_reason', 400);
    return id;
  }
  async _row(liabilityId, version) {
    const row = await this.store.get(liabilityId);
    if (!row) refuse('liability_not_found', 404);
    if (row.version !== version) refuse('version_conflict');   // the analyst acts on what the analyst saw
    return row;
  }
  _save(row, action, by = 'system', extra = {}) {
    const at = this._now();
    return this.store.update({ ...row, updatedAt: at, history: [...(row.history ?? []), { action, by, at, ...extra }].slice(-HISTORY_MAX) });
  }
  _audit(type, actor, row, summary) {
    notifyAudit(this.getAudit(), { type, actor, subject: { kind: 'kya_liability', id: row.liabilityId }, summary, refs: [row.liabilityId, row.disputeId, ...(row.operatorId ? [row.operatorId] : [])] });
  }
  async _flag(row, code) {
    if ((row.attentionCodes ?? []).includes(code)) return row;
    this.stats.attention++;
    return this._save({ ...row, attention: row.attention ?? code, attentionCodes: [...(row.attentionCodes ?? []), code] }, 'attention', 'system', { code });
  }

  async _evaluate(dispute) {
    const { facts, refs } = await this.evidence.forLiability(dispute);
    return { proposal: { ...proposeLiability(facts), digest: digestOf(facts) }, refs };
  }

  /** Creates the proposal of one agent dispute, or refreshes it while nobody has confirmed it. */
  propose(dispute) {
    const liabilityId = liabilityIdFor(dispute.disputeId);
    return this.withLock(`liability:${liabilityId}`, async () => {
      const row = await this.store.get(liabilityId);
      if (row && row.status !== 'proposed') return row;
      const { proposal, refs } = await this._evaluate(dispute);
      const at = this._now();
      if (!row) {
        this.stats.proposed++;
        return this.store.put({
          liabilityId, disputeId: dispute.disputeId, checkoutId: dispute.checkoutId, requestId: refs.requestId ?? null, mandateId: refs.mandateId ?? null, agentId: refs.agentId ?? null,
          operatorId: refs.operatorId ?? null, keyRef: refs.keyRef ?? null, status: 'proposed', version: 1, proposal: { ...proposal, at }, pendingApproval: null, confirmed: null, reopened: false,
          recovery: null, attention: null, attentionCodes: [], history: [{ action: 'proposed', by: 'system', at }], createdAt: at, updatedAt: at, runId: dispute.runId ?? null, simulated: dispute.simulated === true
        });
      }
      if (row.proposal.digest === proposal.digest) return row;
      return this._save({ ...row, version: row.version + 1, proposal: { ...proposal, at }, pendingApproval: null }, 'proposal_changed');
    });
  }

  async confirm({ liabilityId, version, party, reasonCode, reviewer }) {
    const reviewerId = this._reviewer(reviewer, reasonCode, CONFIRM_REASONS);
    if (!LIABILITY_PARTIES.includes(party)) refuse('invalid_party', 400);
    return this.withLock(`liability:${liabilityId}`, async () => {
      let row = await this._row(liabilityId, version);
      if (row.status !== 'proposed') refuse('not_proposed');
      if (party === 'operator' && !row.operatorId) refuse('operator_unknown');
      const dispute = await this.disputes.get(row.disputeId);
      if (!dispute) refuse('dispute_not_found', 404);
      const { proposal } = await this._evaluate(dispute);
      if (proposal.digest !== row.proposal.digest) {   // a key was revoked as compromised, ... since the analyst looked
        await this._save({ ...row, version: row.version + 1, proposal: { ...proposal, at: this._now() }, pendingApproval: null }, 'proposal_changed');
        refuse('proposal_changed');
      }
      const override = party !== row.proposal.party;
      if (override && reasonCode !== 'override_documented') refuse('override_reason_required', 400);
      let first = null;
      if (override || row.reopened) {
        const p = row.pendingApproval;
        const age = p ? this.clock() - Date.parse(p.at) : NaN;
        first = p && p.party === party && p.version === row.version && age >= 0 && age < SECOND_REVIEW_TTL_MS ? p : null;
        if (!first) {
          await this._save({ ...row, pendingApproval: { party, version: row.version, reviewerId, reasonCode, at: this._now() } }, 'first_approval', reviewerId, { party });
          this._audit(KYA_AUDIT_TYPES.liabilityApprovalRecorded, reviewerId, row, { party, proposed: row.proposal.party, rule: row.proposal.rule, reasonCode });
          return { status: 'proposed', pendingSecondReview: true, version: row.version };
        }
        if (first.reviewerId === reviewerId) refuse('second_reviewer_required');
      }
      const at = this._now();
      row = await this._save({
        ...row, status: 'confirmed', version: row.version + 1, pendingApproval: null,
        confirmed: { party, override, reviewerId, firstReviewerId: first?.reviewerId ?? null, reasonCode, at, digest: row.proposal.digest }
      }, 'confirmed', reviewerId, { party });
      this.stats.confirmed++;
      this._audit(KYA_AUDIT_TYPES.liabilityConfirmed, reviewerId, row, { party, proposed: row.proposal.party, rule: row.proposal.rule, override, secondReviewer: Boolean(first), reasonCode });
      await this.riskEvents?.liabilityAssigned(row);   // failure-isolated inside the writer
      return { status: 'confirmed', pendingSecondReview: false, version: row.version };
    });
  }

  /** The loss this dispute really caused: terminal, posted and equal to the disputed amount; else there is nothing to recover. */
  async _settledLoss(row) {
    const d = await this.disputes.get(row.disputeId);
    const ok = d && ['lost', 'accepted'].includes(d.state) && d.settled === true && !d.attention && d.loss?.posted === true
      && Number.isSafeInteger(d.loss.amountCents) && d.loss.amountCents === d.amountCents && d.currency === 'USD';
    return ok ? d.loss : null;
  }
  _posting(row, kind) {
    const r = row.recovery;
    return { kind, postingKey: postingKeyFor(kind, row.liabilityId, String(r.seq)), operatorId: row.operatorId, amountCents: r.amountCents, simulated: row.simulated === true };
  }

  async recover({ liabilityId, version, reviewer }) {
    const reviewerId = this._reviewer(reviewer);
    return this.withLock(`liability:${liabilityId}`, async () => {
      let row = await this._row(liabilityId, version);
      if (row.status === 'recovered') return { status: 'exists', version: row.version, amountCents: row.recovery.amountCents };
      if (row.status !== 'confirmed' || row.confirmed?.party !== 'operator') refuse('not_recoverable');
      if (row.confirmed.reviewerId === reviewerId) refuse('second_reviewer_required');
      const loss = await this._settledLoss(row);
      if (!loss) refuse('no_settled_loss');
      const pending = row.recovery?.status === 'pending';
      if (!pending) {   // money never moves on a basis that changed after the confirmation: reopen and confirm again
        const { proposal } = await this._evaluate(await this.disputes.get(row.disputeId));
        if (proposal.digest !== row.confirmed.digest) { await this._flag(row, 'inputs_changed'); refuse('inputs_changed'); }
      }
      if (pending && row.recovery.amountCents !== loss.amountCents) { await this._flag(row, 'recovery_amount_changed'); refuse('recovery_amount_changed'); }
      return this.withLock(`reserve:${row.operatorId}`, async () => {
        const recovery = pending ? row.recovery : { seq: (row.recovery?.seq ?? 0) + 1, status: 'pending', amountCents: loss.amountCents, lossId: loss.lossId, reviewerId, at: this._now(), entryIds: [], reversal: null };
        const posting = this._posting({ ...row, recovery }, 'recovery');
        const { debit } = await this.ledger.legs(posting);
        // A debit that already landed is in the balance; otherwise the whole amount must be there. Nothing is written if not.
        if (!debit && (await this.ledger.balanceCents(row.operatorId)) < recovery.amountCents) refuse('reserve_insufficient', 422);
        if (!pending) row = await this._save({ ...row, recovery }, 'recovery_started', reviewerId);   // write-ahead
        const posted = await this.ledger.post(posting);   // throws: the intent stays pending; the same call resumes it
        row = await this._recovered(row, posted.entryIds, reviewerId);
        return { status: 'recovered', version: row.version, amountCents: recovery.amountCents };
      });
    });
  }
  /** The only place a recovery becomes final, so a recovery the sweep adopts is audited too (`completedBy: 'system'`). */
  async _recovered(row, entryIds, by) {
    const saved = await this._save({ ...row, status: 'recovered', recovery: { ...row.recovery, status: 'posted', entryIds, completedBy: by } }, 'recovered', by);
    this.stats.recovered++;
    this._audit(KYA_AUDIT_TYPES.liabilityRecovered, saved.recovery.reviewerId, saved, { amountUsd: saved.recovery.amountCents / 100, completedBy: by, confirmedBy: saved.confirmed.reviewerId, postingRef: this._posting(saved, 'recovery').postingKey });
    return saved;
  }

  /** Gives a recovery back. Analyst-initiated only, by someone other than the reviewer who made the recovery. */
  async reverse({ liabilityId, version, reasonCode, reviewer }) {
    const reviewerId = this._reviewer(reviewer, reasonCode, REVERSAL_REASONS);
    return this.withLock(`liability:${liabilityId}`, async () => {
      let row = await this._row(liabilityId, version);
      if (row.status === 'reversed') return { status: 'exists', version: row.version };
      if (row.status !== 'recovered') refuse('not_reversible');
      if ([row.recovery.reviewerId, row.recovery.completedBy].includes(reviewerId)) refuse('second_reviewer_required');
      return this.withLock(`reserve:${row.operatorId}`, async () => {
        const { debit, credit } = await this.ledger.legs(this._posting(row, 'recovery'));
        if (!debit || !credit) { await this._flag(row, 'recovery_posting_missing'); refuse('recovery_posting_missing'); }
        if (!row.recovery.reversal) row = await this._save({ ...row, recovery: { ...row.recovery, reversal: { status: 'pending', reviewerId, reasonCode, at: this._now(), entryIds: [] } } }, 'reversal_started', reviewerId);
        const posting = this._posting(row, 'reversal');
        const posted = await this.ledger.post(posting);
        row = await this._reversed(row, posted.entryIds, reviewerId);
        return { status: 'reversed', version: row.version };
      });
    });
  }
  async _reversed(row, entryIds, by) {
    const reversal = { ...row.recovery.reversal, status: 'posted', entryIds, completedBy: by };
    const saved = await this._save({ ...row, status: 'reversed', recovery: { ...row.recovery, reversal } }, 'reversed', by);
    this.stats.reversed++;
    this._audit(KYA_AUDIT_TYPES.recoveryReversed, reversal.reviewerId, saved, { amountUsd: saved.recovery.amountCents / 100, reasonCode: reversal.reasonCode, completedBy: by, postingRef: this._posting(saved, 'reversal').postingKey });
    return saved;
  }

  /** Back to `proposed`, only while no recovery is outstanding; the next confirmation then always needs two reviewers. */
  async reopen({ liabilityId, version, reasonCode, reviewer }) {
    const reviewerId = this._reviewer(reviewer, reasonCode, REOPEN_REASONS);
    return this.withLock(`liability:${liabilityId}`, async () => {
      let row = await this._row(liabilityId, version);
      if (!['confirmed', 'reversed'].includes(row.status)) refuse('not_reopenable');
      if (row.status === 'confirmed' && row.recovery?.status === 'pending') {
        const { debit, credit } = await this.ledger.legs(this._posting(row, 'recovery'));
        if (debit || credit) refuse('recovery_in_progress');
      }
      // `abandoned` keeps the sequence: a posting key is never used for two recoveries.
      const recovery = row.recovery && { ...row.recovery, status: row.recovery.status === 'pending' ? 'abandoned' : row.recovery.status };
      row = await this._save({ ...row, status: 'proposed', version: row.version + 1, reopened: true, confirmed: null, pendingApproval: null, recovery }, 'reopened', reviewerId, { reasonCode });
      this._audit(KYA_AUDIT_TYPES.liabilityReopened, reviewerId, row, { reasonCode });
      return { status: 'proposed', version: row.version };
    });
  }

  async deposit({ operatorId, amountUsd, depositRef, reviewer }) {
    const reviewerId = this._reviewer(reviewer);
    const amountCents = centsOf(amountUsd);
    if (amountCents === null) refuse('amount_invalid', 422);
    if (typeof depositRef !== 'string' || !CLIENT_REF_RE.test(depositRef)) refuse('deposit_ref_invalid', 400);
    const op = OPERATOR_ID_RE.test(String(operatorId)) ? await this.operators.get(operatorId) : null;
    if (!op) refuse('operator_not_found', 404);
    if (op.status === 'pending') refuse('operator_not_active');
    return this.withLock(`reserve:${operatorId}`, async () => {
      const posting = { kind: 'deposit', postingKey: postingKeyFor('deposit', operatorId, depositRef), operatorId, amountCents, simulated: op.simulated === true };
      const r = await this.ledger.post(posting);   // the ledger pair is the record: there is no second row to disagree with it
      if (r.status !== 'exists') notifyAudit(this.getAudit(), { type: KYA_AUDIT_TYPES.reserveDeposited, actor: reviewerId, subject: { kind: 'kya_operator', id: operatorId }, summary: { amountUsd: amountCents / 100, postingRef: posting.postingKey }, refs: [operatorId] });
      return { status: r.status === 'exists' ? 'exists' : 'posted', balanceCents: await this.ledger.balanceCents(operatorId) };
    });
  }

  sweep() { return (this._sweeping ??= this._sweep().finally(() => { this._sweeping = null; })); }
  /** Proposes, refreshes, finishes bookkeeping of postings that landed, and flags. It never writes the ledger. */
  async _sweep() {
    const guard = async (work) => { try { await work(); } catch { this.stats.sweepFailed++; } };
    await guard(async () => { for (const d of await this.disputes.listAgentDisputes()) await guard(() => this.propose(d)); });
    for (const status of ['confirmed', 'recovered']) {
      await guard(async () => {
        for (const { liabilityId } of await this.store.listWhere('status', status)) {
          await guard(() => this.withLock(`liability:${liabilityId}`, async () => { const row = await this.store.get(liabilityId); if (row?.status === status) await this._settle(row); }));
        }
      });
    }
  }
  async _settle(row) {
    if (row.status === 'confirmed' && row.recovery?.status === 'pending') {
      const { debit, credit } = await this.ledger.legs(this._posting(row, 'recovery'));
      if (debit && credit) { this.stats.adopted++; row = await this._recovered(row, [debit.entryId, credit.entryId], 'system'); }
      else if (debit || credit) return void await this._flag(row, 'recovery_half_posted');
    }
    if (row.status === 'recovered' && row.recovery.reversal?.status === 'pending') {
      const { debit, credit } = await this.ledger.legs(this._posting(row, 'reversal'));
      if (debit && credit) { this.stats.adopted++; return void await this._reversed(row, [debit.entryId, credit.entryId], 'system'); }
    }
    if (row.status === 'recovered' && !(await this._settledLoss(row))) return void await this._flag(row, 'recovery_basis_gone');
    const dispute = await this.disputes.get(row.disputeId);
    if (dispute && (await this._evaluate(dispute)).proposal.digest !== row.confirmed.digest) await this._flag(row, 'inputs_changed');
  }
}
```

**What happens when something fails**

| Failure | State afterwards | Way out |
|---|---|---|
| before the write-ahead | `confirmed`, no recovery | click again |
| after the write-ahead, before the ledger | `pending`, no legs | click again, or reopen |
| after the first leg | `pending`, half pair; flagged `recovery_half_posted`; reopening refused | click again: the pair is completed |
| after both legs, before the row | `pending`, full pair | the sweep adopts it, or click again |
| loss changed while pending | flagged `recovery_amount_changed` | reopen if no leg exists; else controller |
| foreign row under our id | `posting_conflict`, nothing written | controller |
| dispute or loss changed after recovery | flagged `recovery_basis_gone` | an analyst reverses |
| evidence changed after confirmation | flagged `inputs_changed`; recovery refused | reopen, two reviewers |

**Risk event:** `riskEvents.liabilityAssigned(row)`: id `RE-KYA-` + letters of `liability:<liabilityId>:<version>`; kind `liability_assigned`; metadata `{ liabilityId, party, rule, rulesVersion }` and nothing else. A failure is counted, never thrown. If A13 holds, the same place calls `ReputationService.record` for the operator party.

**API** (existing routers and prefix `/api/kya`; strict bodies; codes only)

| Route | Auth | Body → answer |
|---|---|---|
| `GET /liability?status&attention&cursor` | admin | list, newest first, at most 100 |
| `GET /liability/:liabilityId` | admin | case, facts of the current proposal, dispute state and amounts, reserve balance, history |
| `GET /liability/summary` | admin | gross loss, recovered, reversed, net, by party and by rule |
| `POST /liability/:liabilityId/confirm` | admin + reviewer | `{ version, party, reasonCode }` |
| `POST /liability/:liabilityId/recover` | admin + reviewer | `{ version }` |
| `POST /liability/:liabilityId/reverse` | admin + reviewer | `{ version, reasonCode }` |
| `POST /liability/:liabilityId/reopen` | admin + reviewer | `{ version, reasonCode }` |
| `POST /operators/:operatorId/reserve-deposits` | admin + reviewer | `{ amountUsd, depositRef }` |

- An unknown body key (such as `reviewerId` or `amountCents`) → 400 `invalid_request`. The amount of a recovery is never taken from a request.
- Views are built field by field and never contain `purchase.counterparty`, the hash subject, a principal hash or mask, or a public key.
- 033 missing → 503 `{ code: 'migration_033_missing', migrationRequired: true }` on these routes only.
- `/status` gains `liability: { enabled, reason, stats }`.

**Wiring**
- `startLiability({ env, getDb, services, verificationOf, disputeReader, getAudit, clock })` in `liability/boot.js`: probe 033, build `AgentEvidence`, `ReserveLedger`, `LiabilityService`, start a sweep every 60 s (first after 30 s, `unref`). `KYA_LIABILITY=false` or no reader → off with a code. K1–K3 continue in every case.
- `server.js`: `startPaymentsServices({ …, agentEvidence })` with `agentEvidence = (input) => { const e = getKyaRuntime()?.liability?.evidence; if (!e) throw Object.assign(new Error('kya_unavailable'), { code: 'kya_unavailable' }); return e.forRepresentment(input); }`, and `startKyaServices({ …, disputeReader: createAgentDisputeReader({ getDb: getDbOps }) })`. A gateway test pins both lines and that no other file joins the two domains.
- `AgentEvidence` must exist even when the liability service is off because of 033.

**Cleanup of a run** (`simulator/cleanup.js`; needs `KYA_HASH_KEY`, which the CLI already requires): read everything first; refuse a non-simulated row; then delete (1) `financial_ledger` rows whose `sellerId` is the reserve subject of an operator of this run **and** `metadata.source === 'kya'` **and** `metadata.simulated === true`, (2) `kya_liability`, (3) the rest as before, operators last. Any other row on such a subject → `foreign_row`, nothing deleted. KYA cleanup runs before the Payments cleanup of the same run.

**Tests [executed]** — `liability-money.test.js`:

```js
// backend/services/kya/__tests__/liability-money.test.js — plan K4 rulings 5-11: every way money could move twice or wrongly.
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { fakeQueryDb } from '../../../evaluation/shared/memory-query-db.js';

const dbRef = vi.hoisted(() => ({ current: null }));
vi.mock('../../../shared/common/database-factory.js', () => ({ getDbOps: () => dbRef.current }));
const { default: { FinancialLedger }, TRANSACTION_TYPES, MANAGED_TYPES } = await import('../../financial-platform/services/ledger.js');
const { createKeyedHasher } = await import('../../../agents/core/agent-identity/hashing.js');
const { createKyaStores } = await import('../stores.js');
const { ReserveLedger, postingKeyFor } = await import('../liability/reserve-ledger.js');
const { LiabilityService, liabilityIdFor } = await import('../liability/service.js');

const T0 = Date.parse('2026-12-24T12:00:00.000Z');
const OP = 'KOP-AAAAAAAAAAAAAAAA';
const DISPUTE = 'PDS-aaaaaaaaaaaaaaaaaaaa';
const [ANA, BEN, CAZ] = ['ana', 'ben', 'caz'].map(reviewerId => ({ reviewerId }));
const OUTSIDE = { found: true, codes: ['over_per_purchase_cap'], signatureVerified: true, mandateSignature: 'valid', scope: 'out_of_scope', keyCompromise: 'none', hijackSignal: false };
let db, now, audit, facts, dispute, svc, stores, fail;

function build() {
  const ledger = new FinancialLedger();
  const insert = db.insert;
  dbRef.current = { ...db, insert: async (table, ...rest) => { if (table === 'financial_ledger' && fail?.(rest[1])) throw new Error('db down'); return insert(table, ...rest); } };
  stores = createKyaStores({ getDb: () => dbRef.current });
  return new LiabilityService({
    store: stores.liability, operators: stores.operators, evidence: { forLiability: async () => ({ facts, refs: { operatorId: OP, requestId: 'KRQ-AAAAAAAAAAAAAAAA' } }) },
    disputes: { get: async (id) => (id === DISPUTE ? dispute : null), listAgentDisputes: async () => [dispute] },
    ledger: new ReserveLedger({ getDb: () => dbRef.current, hasher: createKeyedHasher('ab'.repeat(32)), ledger, clock: () => now }),
    getAudit: () => ({ record: async (e) => { audit.push(e); } }), clock: () => now
  });
}
const ledgerRows = () => [...(db.tables.get('financial_ledger')?.values() ?? [])].map(r => r.data);
const net = (account) => ledgerRows().filter(r => r.accountType === account).reduce((s, r) => s + (r.entryType === 'CREDIT' ? 1 : -1) * Math.round(r.amount * 100), 0);
const L = liabilityIdFor(DISPUTE);
const row = () => stores.liability.get(L);
const at = async () => ({ liabilityId: L, version: (await row()).version });
const deposit = (amountUsd, depositRef = 'deposit-0001') => svc.deposit({ operatorId: OP, amountUsd, depositRef, reviewer: ANA });
const confirmed = async (party = 'operator') => { await svc.sweep(); await svc.confirm({ ...(await at()), party, reasonCode: 'evidence_reviewed', reviewer: ANA }); };
const recover = async (reviewer = BEN) => svc.recover({ ...(await at()), reviewer });
const reverse = async (reviewer = CAZ) => svc.reverse({ ...(await at()), reasonCode: 'assigned_in_error', reviewer });
const types = () => audit.map(e => e.type);

beforeEach(async () => {
  db = fakeQueryDb({ slow: true }); now = T0; audit = []; fail = null; facts = { ...OUTSIDE };
  dispute = { disputeId: DISPUTE, checkoutId: 'CHK-1', state: 'lost', settled: true, attention: null, amountCents: 4999, currency: 'USD', loss: { lossId: 'PLS-1', amountCents: 4999, posted: true }, runId: null, simulated: true };
  svc = build();
  await stores.operators.put({ operatorId: OP, status: 'active', simulated: true, runId: null });
});

describe('reserve and recovery', () => {
  it('posts one balanced pair; two clicks at once and a later click add nothing', async () => {
    await deposit(100); await confirmed();
    const v = await at();
    const r = await Promise.allSettled([svc.recover({ ...v, reviewer: BEN }), svc.recover({ ...v, reviewer: CAZ })]);
    expect(r.map(x => x.value?.status).sort()).toEqual(['exists', 'recovered']);
    expect((await recover()).status).toBe('exists');
    expect(ledgerRows()).toHaveLength(4);
    expect([net('OPERATOR_RESERVE'), net('FRAUD_LOSS'), net('SETTLEMENT')]).toEqual([5001, 4999, -10000]);
    expect(types().filter(t => t === 'kya.liability_recovered')).toHaveLength(1);
    expect(JSON.stringify(ledgerRows())).not.toMatch(/KOP-|PDS-|CHK-|KLB-/);
  });
  it('two service instances (two processes) cannot double post one recovery', async () => {
    await deposit(100); await confirmed();
    const v = await at(); const other = build();
    await Promise.allSettled([svc.recover({ ...v, reviewer: BEN }), other.recover({ ...v, reviewer: BEN })]);
    expect(ledgerRows()).toHaveLength(4);
    expect(net('OPERATOR_RESERVE')).toBe(5001);
  });
  it('never overdraws: refuses with nothing written, then works after a deposit', async () => {
    await deposit(49.98); await confirmed();
    await expect(recover()).rejects.toMatchObject({ code: 'reserve_insufficient', status: 422 });
    expect(ledgerRows()).toHaveLength(2); expect((await row()).recovery).toBeNull();
    await deposit(0.01, 'deposit-0002');
    expect((await recover()).status).toBe('recovered');
    expect(net('OPERATOR_RESERVE')).toBe(0);
  });
  it.each([['before any leg', () => true, 2], ['after the debit leg', (id) => id.endsWith('-C'), 3]])('a failure %s leaves the intent pending; a retry completes it once', async (_n, when, rows) => {
    await deposit(49.99); await confirmed(); fail = when;
    await expect(recover()).rejects.toThrow('db down');
    expect(ledgerRows()).toHaveLength(rows); expect(await row()).toMatchObject({ status: 'confirmed', recovery: { status: 'pending' } });
    fail = null; now += 60000; await svc.sweep();
    expect(ledgerRows()).toHaveLength(rows);   // the sweep never writes the ledger
    if (rows === 3) await expect(svc.reopen({ ...(await at()), reasonCode: 'new_evidence', reviewer: ANA })).rejects.toMatchObject({ code: 'recovery_in_progress' });
    expect((await recover()).status).toBe('recovered');
    expect(net('OPERATOR_RESERVE')).toBe(0); expect(ledgerRows()).toHaveLength(4);
  });
  it('the row write fails after the ledger: the sweep adopts the pair and audits it, no third leg', async () => {
    await deposit(100); await confirmed();
    const update = stores.liability.update.bind(stores.liability); let n = 0;
    svc.store = { get: (id) => stores.liability.get(id), listWhere: (...a) => stores.liability.listWhere(...a), put: (r) => stores.liability.put(r), update: (r) => { if (++n === 2) throw new Error('db down'); return update(r); } };
    await expect(recover()).rejects.toThrow('db down');
    await svc.sweep();
    expect(await row()).toMatchObject({ status: 'recovered', recovery: { reviewerId: 'ben', completedBy: 'system' } });
    expect(ledgerRows()).toHaveLength(4); expect(types()).toContain('kya.liability_recovered');
  });
  it('a foreign row under our entry id is a conflict, never overwritten', async () => {
    await deposit(100); await confirmed();
    const id = `LED-${postingKeyFor('recovery', L, '1')}-D`;
    await db.insert('financial_ledger', 'entry_id', id, { entryId: id, ledgerEntryGroup: 'x', amount: 1 });
    await expect(recover()).rejects.toMatchObject({ code: 'posting_conflict' });
    expect(ledgerRows()).toHaveLength(3);
  });
  it.each([
    ['open', { state: 'submitted' }], ['won', { state: 'won' }], ['unsettled', { settled: false }], ['flagged', { attention: 'imbalanced' }],
    ['no loss row', { loss: null }], ['loss not posted', { loss: { lossId: 'PLS-1', amountCents: 4999, posted: false } }], ['another amount', { loss: { lossId: 'PLS-1', amountCents: 5000, posted: true } }]
  ])('dispute %s: nothing to recover', async (_n, change) => {
    await deposit(100); await confirmed(); Object.assign(dispute, change);
    await expect(recover()).rejects.toMatchObject({ code: 'no_settled_loss' }); expect(ledgerRows()).toHaveLength(2);
  });
  it('the dispute is decided for us after the recovery: flagged, money moves only by a reversal', async () => {
    await deposit(100); await confirmed(); await recover();
    dispute.state = 'won'; await svc.sweep(); await svc.sweep();
    expect(await row()).toMatchObject({ status: 'recovered', attention: 'recovery_basis_gone' }); expect(ledgerRows()).toHaveLength(4);
    await expect(reverse(BEN)).rejects.toMatchObject({ code: 'second_reviewer_required' });
    expect((await reverse()).status).toBe('reversed'); expect((await reverse()).status).toBe('exists');
    expect(net('OPERATOR_RESERVE')).toBe(10000); expect(ledgerRows()).toHaveLength(6);
  });
  it('after a reversal the case can be assigned and recovered again under a new posting key', async () => {
    await deposit(100); await confirmed(); await recover(); await reverse();
    await svc.reopen({ ...(await at()), reasonCode: 'recovery_reversed', reviewer: ANA });
    const again = async (reviewer) => svc.confirm({ ...(await at()), party: 'operator', reasonCode: 'evidence_reviewed', reviewer });
    expect((await again(ANA)).pendingSecondReview).toBe(true);
    expect((await again(BEN)).status).toBe('confirmed');
    await recover(CAZ);
    expect(net('OPERATOR_RESERVE')).toBe(5001); expect(ledgerRows()).toHaveLength(8);
  });
  it('a deposit is idempotent on its reference; another amount is a conflict; amounts are whole cents', async () => {
    expect((await deposit(10)).status).toBe('posted'); expect((await deposit(10)).status).toBe('exists');
    await expect(deposit(11)).rejects.toMatchObject({ code: 'posting_conflict' });
    for (const bad of [0, -1, 0.001, NaN, '10', 100000.01]) await expect(deposit(bad, 'deposit-0009')).rejects.toMatchObject({ code: 'amount_invalid' });
    expect(net('OPERATOR_RESERVE')).toBe(1000);
  });
  it('the general ledger entry points cannot write or reverse reserve postings', async () => {
    await deposit(10);
    const g = new FinancialLedger();
    for (const type of MANAGED_TYPES) await expect(g.record({ type, sellerId: 'x', amount: 1 })).rejects.toMatchObject({ code: 'managed_type' });
    for (const side of ['debitAccount', 'creditAccount']) await expect(g.record({ type: 'REVERSAL', sellerId: 'x', amount: 1, metadata: { [side]: 'OPERATOR_RESERVE' } })).rejects.toMatchObject({ code: 'managed_type' });
    await expect(g.reverse(ledgerRows()[0].ledgerEntryGroup, 'x')).rejects.toMatchObject({ code: 'managed_type' });
    await expect(g.recordWithId({ type: 'SELLER_PAYOUT', sellerId: 'x', amount: 1 }, { entryId: 'LED-KLG-AAAAAAAAAAAAAAAA', timestamp: new Date(T0).toISOString() })).rejects.toMatchObject({ code: 'managed_type' });
    expect(TRANSACTION_TYPES.OPERATOR_RECOVERY).toMatchObject({ debit: 'OPERATOR_RESERVE', credit: 'FRAUD_LOSS' });
  });
});

describe('confirmation', () => {
  it('two confirmations at once: one wins, the other sees version_conflict', async () => {
    await svc.sweep(); const v = await at();
    const r = await Promise.allSettled([ANA, BEN].map(reviewer => svc.confirm({ ...v, party: 'operator', reasonCode: 'evidence_reviewed', reviewer })));
    expect(r.map(x => x.value?.status ?? x.reason.code).sort()).toEqual(['confirmed', 'version_conflict']);
    expect(types()).toEqual(['kya.liability_confirmed']);
  });
  it('an override needs two different reviewers inside 24 h', async () => {
    await svc.sweep();
    const go = async (reviewer, party = 'platform') => svc.confirm({ ...(await at()), party, reasonCode: 'override_documented', reviewer });
    expect((await go(ANA)).pendingSecondReview).toBe(true);
    await expect(go(ANA)).rejects.toMatchObject({ code: 'second_reviewer_required' });
    now += 24 * 3600e3; expect((await go(BEN)).pendingSecondReview).toBe(true);
    expect((await go(CAZ, 'principal')).pendingSecondReview).toBe(true);   // another party: a new first approval
    expect((await go(ANA, 'principal')).status).toBe('confirmed');
  });
  it('the inputs changed since the analyst looked: refused, the new proposal is shown', async () => {
    await svc.sweep(); const v = await at(); facts = { ...facts, keyCompromise: 'confirmed' };
    await expect(svc.confirm({ ...v, party: 'operator', reasonCode: 'evidence_reviewed', reviewer: ANA })).rejects.toMatchObject({ code: 'proposal_changed' });
    expect((await row()).proposal.rule).toBe('key_compromised');
  });
  it('the inputs changed after the confirmation: no money moves until it is reopened', async () => {
    await deposit(100); await confirmed(); facts = { ...facts, hijackSignal: true };
    await expect(recover()).rejects.toMatchObject({ code: 'inputs_changed' }); expect(ledgerRows()).toHaveLength(2);
  });
  it('the confirming reviewer cannot recover; no reviewer, no action; only the operator party is recoverable', async () => {
    await deposit(100); await confirmed();
    await expect(recover(ANA)).rejects.toMatchObject({ code: 'second_reviewer_required' });
    await expect(recover(null)).rejects.toMatchObject({ status: 401 });
    await svc.reopen({ ...(await at()), reasonCode: 'new_evidence', reviewer: ANA });
    for (const reviewer of [ANA, BEN]) await svc.confirm({ ...(await at()), party: 'platform', reasonCode: 'override_documented', reviewer });
    await expect(recover(CAZ)).rejects.toMatchObject({ code: 'not_recoverable' });
  });
  it('a sweep never moves money', async () => {
    await deposit(100); await confirmed(); for (let i = 0; i < 3; i++) await svc.sweep(); expect(ledgerRows()).toHaveLength(2);
  });
});
```

**Steps**
- [ ] 4.1 Add the test above, and failing tests for:
  - API: missing admin token, missing or unknown reviewer token, each unknown body key, malformed ids, wrong `version`, each error status; two parallel `recover` requests through the router → one posting; a scan of every answer for `BYR-`, `SLR-`, `kpr_`, `krv_`, `"x":`;
  - audit: exactly one entry per completed action, none for a refused one, the actor is always the token's reviewer;
  - risk event content; a failing writer does not fail the confirmation;
  - boot: 033 missing, reader missing, `KYA_LIABILITY=false`, Payments off, KYA off; stop during a sweep;
  - sweep: one broken dispute does not stop the others; 300 disputes; a dispute removed by cleanup;
  - cleanup: only this run's rows go; seller, Payments and other runs' ledger rows survive; a non-simulated deposit on the same operator stops it.
- [ ] 4.2 Implement; full suite; eslint.
- [ ] 4.3 Commit `feat(kya): liability cases with analyst confirmation and reserve recovery (K4 task 4)`.
- [ ] 4.4 **Review with two reviewers:** one for the spec, one for money safety only, given the failure table and the code but not this plan's conclusions.

---

### Task 5: Simulator disputes and the friendly-fraud evaluation

**Files**
- Create: `services/kya/simulator/{plan-k4,dispute-event}.js`, `evaluation/kya/friendly-fraud/{paired-decision,episode,metrics,cli}.js`, `evaluation/kya/config/friendly-fraud-eval-v1.json`, tests beside them
- Modify: `simulator/{runner,cli,seed-rules,ground-truth-store}.js`, `evaluation/kya/seeds.js`, `domain-separation.test.js` (allow-list: `evaluation/kya/friendly-fraud/{paired-decision,episode}.js` and their tests → `agents/core/payment-risk/representment.js`, `services/payments/disputes/*`, `services/payments/simulator/issuer-decision.js`, `evaluation/payments/memory-ledger.js`; nothing else), `package.json` (`kya:evaluate-friendly-fraud`)

**Plan** — `planK4Run({ runId, seed, … })` on top of `planK2Run` (output untouched). Causes per seed, stored only in `kya_ground_truth`:

| Cause | Default per seed | How | Correct party |
|---|---|---|---|
| `friendly_fraud` | 40 | valid purchase; the account holder disputes it as `fraud` | principal |
| `outside_mandate` | 12 | over the cap, wrong category or counterparty, accepted in shadow | operator |
| `key_compromised` | 12 | purchase with a stolen key; the operator revokes it as `key_compromised` later, half of them only **after** the first proposal | operator |
| `invalid_accepted` | 12 | bad signature or dead key, accepted in shadow | platform |
| `genuine_victim` | 20 | the agent was manipulated and bought **inside** the mandate; half through a page K2 can flag, half with no visible trace | not the principal |
| lookalike `key_retired` | 8 | friendly fraud whose key was later retired normally | principal |
| lookalike `other_reason` | 12 | valid purchase disputed as not received or not as described | principal rule may fire; reported separately |

- The untraceable half of `genuine_victim` is the case the rules must get wrong. It stays in every dataset and in the report's first table.
- Dispute events use the P3 schema, the network of the checkout and P3's reason codes and delays; restated in `dispute-event.js` and checked against `normalizeDisputeEvent` in a gateway test. No event, id or code names a cause. The analyst steps of a live run go through the API with two reviewers.
- CLI: `--profile k4`; refuses reserved seeds.

**`paired-decision.js` [executed]**

```js
// backend/evaluation/kya/friendly-fraud/paired-decision.js
/** The with / without comparison (plan K4 ruling 15). No issuer rule about mandates exists anywhere else in the repository:
 *  `recognition` is an ASSUMPTION of this report (how far an issuer would credit agent evidence), swept, never tuned. */
import { evidenceStrength, agentEvidenceVerdict } from '../../../agents/core/payment-risk/representment.js';

export const RECOGNITION_LEVELS = Object.freeze([0, 0.25, 0.5, 1]);
/** One dispute, both arms, one roll: the arms differ only in what the packet cites. */
export function pairedDecision({ disputeId, facts, category, baseCites, agentCites, weights, recognition, rollOf, winProbabilityOf }) {
  const strength = evidenceStrength({ facts, citedIds: baseCites, category, weights });
  const supports = agentEvidenceVerdict(facts, [...baseCites, ...agentCites]) === 'supports';
  const withStrength = supports ? Math.min(1, strength + recognition) : strength;
  const roll = rollOf(disputeId);
  const arm = (s) => { const p = winProbabilityOf(s); return { p, won: roll < p }; };
  return { without: arm(strength), with: arm(withStrength), supports };
}
```

```js
// backend/evaluation/kya/__tests__/paired-decision.test.js
import { describe, it, expect } from 'vitest';
import { pairedDecision, RECOGNITION_LEVELS } from '../friendly-fraud/paired-decision.js';
import { buildAgentFacts } from '../../../services/payments/disputes/evidence.js';
import { decisionRoll, winProbability } from '../../../services/payments/simulator/issuer-decision.js';
import { EVIDENCE_WEIGHTS } from '../../../services/payments/disputes/evidence-config.js';

const GOOD = { agent_signature: 'verified', mandate_signature: 'valid', mandate_scope: 'in_scope', agent_key: 'good', mandate_cap: 100, mandate_expiry: '2027-01-15', agent_requests: 1 };
const run = (recognition, agent, i) => {
  const facts = [{ id: 'F1', kind: 'three_ds', value: 'frictionless', available: true }, ...buildAgentFacts(agent)];
  return pairedDecision({ disputeId: `PDS-${i}`, facts, category: 'fraud', baseCites: ['F1'], agentCites: facts.slice(1).map(f => f.id), weights: EVIDENCE_WEIGHTS, recognition, rollOf: decisionRoll, winProbabilityOf: winProbability });
};
const ids = Array.from({ length: 200 }, (_, i) => i);
describe('paired decision', () => {
  it('control: at recognition 0 both arms are identical', () => { for (const i of ids) { const r = run(0, GOOD, i); expect(r.with).toEqual(r.without); } });
  it('evidence that does not support changes nothing at any level', () => { for (const level of RECOGNITION_LEVELS) for (const i of ids) { const r = run(level, { ...GOOD, mandate_scope: 'out_of_scope' }, i); expect(r.with).toEqual(r.without); } });
  it('a higher level never loses a case the lower one won (same roll)', () => { for (const i of ids) { const won = RECOGNITION_LEVELS.map(l => Number(run(l, GOOD, i).with.won)); expect(won).toEqual([...won].sort()); } });
});
```

**Episode:** replay the plan offline (A11), feed the disputes to the real `DisputeService` with the real `EvidenceBuilder` and `AgentEvidence`, run the liability sweep at intake and at the end. `baseCites` = the manual packet's non-agent citations; `agentCites` = the agent facts it cites.

**Report** (`kya-friendly-fraud-v1`)
1. Evidence by cause: supports / contradicts / incomplete, with counts and 95 % Wilson intervals. Named numbers: `friendlyFraudSupported`, `victimWronglySupported`.
2. Proposals: cause × party, at intake and at the end; `principalWronglyProposed`; share with no proposal.
3. Win rate without / with the evidence for `friendly_fraud` and for `genuine_victim`, for each `r`: disputes, won, rate, mean win probability, number of decisions that changed. A cell under 20 disputes says `insufficient_sample`.
4. Control `r = 0`: identical.
5. Disclosures: the text of "How the evaluation avoids measuring its own rule", in full, in the JSON.

**Running it**
- Calibration 3101–3106 checks that every cause occurs and every dispute completes. **Nothing is tuned from its results**: levels, counts and rules are fixed by this plan. The config is then marked `frozen` with a hash over itself, the phrase file, the rule version and the weights version.
- Held-out 3401–3406 refuses, in this order and before building a plan: config not frozen or hash changed; report exists; seeds not exactly the set; no `--confirm-held-out`; dirty working tree. Written with `flag: 'wx'`. An incomplete run or a failed control prints a code, no metric, and writes nothing.

**Steps**
- [ ] 5.1 Failing tests: same seed → same plan; K1 and K2 plan hashes unchanged; each cause present on 9341; leakage scan over ids, events, rows and logs; label wall green; reserved seeds refused by simulator and evaluation.
- [ ] 5.2 Failing tests: the paired tests above; metric arithmetic on hand-made tables, 0 denominators → null; each refusal in order; `wx` with two runs at once; an incomplete episode writes nothing; no file outside `evaluation/` contains `recognition`; the hashes of `issuer-decision.js` and `dispute-evidence-v1.json` equal their values at Task 0.
- [ ] 5.3 Implement; `--seeds 9341` runs and writes nothing; full suite; eslint.
- [ ] 5.4 Commit `feat(kya): agent dispute simulator and friendly-fraud evaluation (K4 task 5)`.
- [ ] 5.5 **Controller:** calibration, freeze, commit; then the held-out run once and commit the report whatever it shows: `eval(kya): friendly fraud on 3401-3406 (run once, write-once)`.

---

### Task 6: Governance and the Liability page

**Files**
- Create: `services/kya/governance/{extension,coverage-kya,fairness-source,fairness-cli}.js` and tests; `src/pages/kya/KyaLiability.jsx`, `src/components/kya/liabilityFormat.js`, `services/kya/__tests__/ui-kya-liability-format.test.js`
- Modify: `gateway/server.js` (one `registerGovernanceExtension(kyaGovernanceExtension)`, one `startFairnessAudits` with scope `kya`), `trust-safety/governance/fairness-runner.js` (usage text only), `package.json` (`kya:fairness`), `src/App.jsx`, `src/components/Layout.jsx`, `kyaApi.js`, `kyaActions.js`, count pins in the coverage tests

**Governance** (pattern: `services/payments/governance/`)
- **Coverage:** each registered KYA policy mapped to its risk, and the controls: signature floor, mandate reservation, reserve overdraw guard, two-person rule, label wall. Notes: every KYA policy is in shadow; liability is proposed, not decided. An unmapped policy shows as a coverage error, so with K3 there are 5 entries, without it 4.
- **Fairness scope `kya`:** subject = operator (id used in process only; published are counts). Dimensions: agent purpose, operator age band, operator country. Rates: refuse, step-up, review (from `kya_actions`, `would_have` included and named as such), operator liability (from confirmed cases). The shared minimum of 20 checks and 5 subjects stays; with few operators most cells will say `insufficient`, which is shown and not hidden. An alert is for a person; nothing changes automatically.
- **Cards:** policy cards come from the registry. Model card for `kya-risk-v1` from K3's `card.js`, else `{ status: 'not_available', reason: 'k3_not_installed' }`. One rule card for `kya-liability-v1`: rules in order, what they cannot know (rulings 1, 5), held-out result.
- `kya:fairness` refuses any other `--scope`, like `payments:fairness`.

**Liability page** (`/kya/liability`, sidebar *KYA Liability* under Trust & Safety, admin)
- Summary: gross loss, recovered, net; cases waiting for confirmation, for a second reviewer, flagged.
- Table: case, dispute state, amount, proposed party with rule in plain words, confirmed party, status, flag.
- Detail: the seven facts with their verdict, each rule code explained, history, reserve balance of the operator, link to the dispute.
- Actions with `AnalystActionForm` and `KyaReviewerBar`: confirm, recover, reverse, reopen, deposit. The recovery dialog names amount, operator and remaining reserve. Buttons are disabled while a request runs. 409 `version_conflict` and `proposal_changed` reload the case and say so. "No party proposed" reads: *The evidence does not settle who is responsible. Choose a party; a second reviewer must agree.*
- States: loading, empty, admin token missing, 033 missing, KYA off.

**Steps**
- [ ] 6.1 Failing tests: every KYA policy is covered; cards with and without K3; fairness on hand-made rows, below the minimum, no operator id in the published result; `kya:fairness` refusals; every party, rule, status, code and error has a text.
- [ ] 6.2 Implement; full suite; `npx vite build`; eslint.
- [ ] 6.3 Commit `feat(kya): liability page, fairness, coverage and cards (K4 task 6)`.

---

### Task 7a: Integration suite and docs

**Files:** create `services/kya/__tests__/kya-4.integration.js`, `evaluation/kya/friendly-fraud/README.md`; modify `CLAUDE.md` (section K4 with an empty "Real results" block), `package.json`, `docs/safety/` coverage page if generated.

Pattern `kya-1.integration.js`: prove every precondition and record the start state before the first write; gateway stopped; seed 3073; test-only hash keys; real Postgres, Redis, Kafka.

- [ ] Signed purchase → verification → Payments → chargeback event → evidence with F14–F20 → proposal `principal`.
- [ ] Out-of-mandate purchase, `lost` → confirm → deposit → recover: two ledger rows, balanced, exact cents.
- [ ] **Twenty parallel recoveries** of one case → two rows. **Ten parallel recoveries of ten cases** against a reserve that holds three → exactly three, seven `reserve_insufficient`, balance never negative.
- [ ] Two `LiabilityService` instances on real Postgres, same recovery at once → two rows.
- [ ] Failure injected before the ledger, after the first leg, after the pair, after the row → each ends in one pair after a retry.
- [ ] Reversal and second recovery → six rows; ledger totals per account as calculated.
- [ ] `POST /ledger/record` and `/ledger/reverse` on reserve types → refused.
- [ ] Restart between write-ahead and posting → the case is still `pending` and can be finished.
- [ ] Cleanup removes exactly what the suite wrote; ledger sums per account equal the start.
- [ ] A Payments-only chargeback goes through unchanged.
- [ ] CLAUDE.md: rules, money rules, failure table, commands, known limits. Commit `test(kya): K4 integration suite and docs (K4 task 7a)`.

---

### Task 7b: Live verification (controller only)

- [ ] 1 Tree clean at the 7a commit; Task 0 snapshot present; full suite equals the baseline plus the new tests.
- [ ] 2 Apply `033-kya-liability.pg.sql` twice; `\d kya_liability`; row counts of all other tables unchanged.
- [ ] 3 `npm run test:integration:kya` with the gateway stopped; record the `[kya-4]` lines.
- [ ] 4 Start the gateway with `KYA_INGRESS_ENABLED=true KYA_SIM_RUN_TAGS=true` on the command line. Expect `liability on`; the K1–K3, ATO, safety and Payments lines unchanged; policies and modes identical to Task 0.
- [ ] 5 Kept run: `npm run kya:simulate -- --profile k4 --seed 3070 …`. Record disputes by cause, evidence verdicts, proposals by party.
- [ ] 6 Analyst path through the API with three reviewers: confirm; an override with two; the same reviewer twice → 409; deposit; recovery by the confirmer → 409; recovery by another; double-click → `exists`; insufficient reserve → 422; reversal. After each, read the ledger rows and the audit entry.
- [ ] 7 Accounting: for each account, start sum + expected postings = end sum. `/ledger/reconcile` balanced.
- [ ] 8 Open ledger routes and a `*` WebSocket subscriber during a disposable run (3071): no `KOP-`, `KAG-`, `KMD-`, `KRQ-`, `KLB-`, `PDS-` with an operator, `BYR-`. Then clean up 3071 (KYA first, then Payments) and show zero rows left.
- [ ] 9 **Paid drafter (cut first):** one start with `PAYMENTS_DISPUTE_DRAFTER=true`, at most 5 drafts on agent disputes. Existing caps stay ($0.02 per attempt, $0.25 per day); hard stop for K4 at $2. Record passed / rejected with codes and the cost. Restart without the flag.
- [ ] 10 Fairness: `npm run kya:fairness -- --dry-run`. Read the coverage and card pages.
- [ ] 11 Open the Liability page in a browser: each state, one confirmation, one recovery.
- [ ] 12 End snapshot: only the kept run's rows are new; audit entries by type match step 6; every policy still in shadow.
- [ ] 13 Write the numbers into CLAUDE.md, including unfavourable ones, and commit `docs(kya): record K4 real results`. Merge and push only when the user says so.

---

## Risks

- **A5 is the fragile assumption.** If Payments stores another counterparty or amount than the agent signed, no principal and no in-scope finding is possible.
- **The hijacked purchase inside the mandate looks like friendly fraud.** If K2 sees no trace, the rules propose the account holder, wrongly. The evaluation measures how often; the analyst decides.
- **Operators choose their own revocation reason** (ruling 5).
- **One gateway process** for the overdraw check. A second gateway needs a database lock first.
- **Audit entries are best effort** throughout the platform: a crash between a deposit's ledger rows and its audit entry leaves the rows without the entry. The ledger rows are the record.
- **The sweep reads all agent disputes every minute.** Fine for simulated volume; needs a window later.
- **One day for K2–K4:** this plan cannot start in full before K2 is finished; only Tasks 1 and 2 can be built early.

## Open questions for the controller

1. Ruling 1: outside the mandate, but accepted by the platform in shadow → operator proposed. Agreed, or platform?
2. Ruling 6 needs three test reviewers for the full live path. Are there enough?
3. Is the $100,000 limit per posting acceptable?

None of them blocks Tasks 1–3.

## Self-review

- Every K4 item of the spec has a task (table at the top). Not built, on purpose: withdrawals from a reserve, partial recovery, automatic reversal, a mandate rule in the live issuer.
- Money cases asked for: double posting (rulings 7–9; tests in 1.3, 4, 7a), concurrent confirmation (`version`), overdraw (rulings 10, 11), failure between case and ledger (failure table), decided or changed after recovery (ruling 12), two-person rule (ruling 6).
- Names used across tasks: `proposeLiability`, `AgentEvidence.forRepresentment / forLiability`, `ReserveLedger.legs / post / balanceCents`, `postingKeyFor`, `liabilityIdFor`, `phrasesFor`, `templateFor`, `agentEvidenceVerdict`, `createAgentDisputeReader`.
- Not verified: everything under "Assumed from K2 and K3", all steps without **[executed]**, and any behaviour on real Postgres.
