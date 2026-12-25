# Friendly-fraud evaluation (KYA K4)

An account holder disputes a purchase that their agent made. Who carries the loss: the account holder, the agent's operator, the
platform, or can nobody be named? The rules (`backend/agents/core/agent-identity/liability.js`) propose an answer, and a person decides.

**All results below are those of rules `kya-liability-v3`. Because of them the rules do not propose the account holder any more** (ruling U34,
`kya-liability-v4`): where v3 named the account holder, v4 names nobody and says that no fault of the operator or the platform was found.
Nothing else in the rules changed. v4 was not measured again: its count is 0 by construction.

This folder measures the proposals against simulated disputes whose true cause is known.

## The result, harm first

Held-out seeds 3401–3406, run once on 2026-12-25: 696 simulated disputes. Report:
`../reports/kya-friendly-fraud-heldout-3401-3406.json`; the one attempt is logged in `../reports/kya-friendly-fraud-heldout-attempts.jsonl`.

| What | Result (95 % interval) |
|---|---|
| **Real victims proposed as the one who pays** | **89 of 120 = 74 % (66–81 %)**; for the other 31 nobody was named |
| … whose agent had read a page with injected instructions | 49 of 60 |
| … without any trace | 40 of 60 |
| Friendly fraud proposed to the account holder | 137 of 240 = 57 % (51–63 %); nobody named: 67; operator: 36 |
| … without the 36 whose key was reported stolen (a rule decides those) | 137 of 204 = 67 % (60–73 %) |

**The proposal of v3 did not tell a victim from a liar.** It named real victims more often than people who commit friendly fraud. "Proposed
to the account holder" means: signed, within the mandate, good key, no trace found. It does not mean the person is lying, so naming the
account holder takes two reviewers (ruling U32).

There is no overall accuracy, on purpose. The report also has a pooled rate (89 of 336 = 26 %). Do not quote it alone: the other three
causes in it cannot be proposed to the account holder at the end, whatever is tested, so they only dilute it.

## Which code it belongs to

The report belongs to commit `8852103` and lists the hash of every file it used. It stays as it is; the seeds are spent (ruling U33).
Of those files these have changed since:

| File | Commit | Why |
|---|---|---|
| `services/kya/liability/service.js` | `47e4e89` | A first approval raises the case's version, so a reviewer with an older screen cannot give the second approval unknowingly |
| `services/kya/liability/service.js` | `c2d1ce9` | Recovery only: a late posting of a recovery that was given up is found; the confirmed amount is stored and must still be the loss; a reopened case whose debit has landed can be confirmed without its dispute |
| `services/kya/liability/service.js` | "fix(kya): the last corrections of the liability page, list and sweep" | Sweep bookkeeping only: a case deleted during a sweep is skipped instead of counted as a failure |
| `services/payments/disputes/dispute-service.js` | "fix(payments): a failed write cannot hide an adverse agent fact" | Submit only: an adverse fact whose write fails is kept in memory; a checkout that cannot be read answers 503 |
| `services/payments/disputes/evidence.js` | the same commit | The check before a submit names a failed checkout read by its own code |
| `agents/core/agent-identity/liability-rules.json`, `liability.js` | "feat(kya): never suggest the account holder" | Rules v4 (U34), see the top |

Up to the change to rules v4, no rule for proposals, no assembly of evidence and no evaluation code changed. The command gives the same output (2,784 disputes, all but
the time of the run) on development seeds 1–24 with the code of `8852103` and with all of these changes.

## Counts that measure nothing

A number with `builtIn: true` is fixed by the plan and the rules together, so it has no rate and no interval:

- The evidence supports the platform against **all 120** real victims. They bought within a valid mandate with a good key, and the
  evidence looks at nothing else.
- Purchases outside the mandate and stolen keys that were reported end with the operator (cap races with nobody); accepted invalid
  requests end with the platform. That shows the rules work as designed, not that they are right about real disputes.

## What it cannot show

- Causes and evidence come from the same simulator. How often each cause occurs is a choice, so no rate is a forecast.
- **How many more disputes would be won** is unknown. The simulated issuer gives a mandate no credit. The win rates in the report are a
  table of four assumptions (`r` = 0, 0.25, 0.5, 1), none of them a finding. Any credit wins disputes against real victims too: at
  `r` = 0.5, 107 of 120 instead of 66.
- An agent that read more than 50 pages is not checked in full, so nobody is named. This causes most of the "nobody" answers (121
  disputes), and one busy simulated agent causes most of those. Shares of "nobody" cannot be compared between causes.
- A key reported stolen puts the loss on the operator **whenever the purchase was made**: the time of the theft is not stored. Friendly
  fraud on such a key goes to the operator too (36 of 240, a share the simulator chose).
- The manipulated pages use calibration texts, on which the scanner was tuned (124 of 990 suspected on development seeds). On texts it
  had not seen, the detector found 0 of 24. Expect it to notice less than it does here.
- Refusals because a mandate's reservation list is full (`reservations_full`) are not played: they need 500 reservations each.
- In a race for the last of a limit, offline times are equal, so nobody can be named. Live they differ.
- Only the manual packet is submitted; no drafter, and no analyst who edits.
- Intervals treat disputes as independent. Several share an agent, key or person: the real uncertainty is larger.
- **Never train a detector on this data.** Parts of the plan give causes away, such as the number of disputes per key.
- A live K4 run can be scored only before its aftermath (the late key reports) changes the evidence.

## Commands

```bash
npm run kya:evaluate-friendly-fraud -- --seeds 9341   # smoke, writes nothing
```

`--calibrate` (seeds 3101–3106) and `--confirm-held-out` (3401–3406) are **spent**. Do not run them again: a second look at held-out data
is not held out. Seeds 1–99 are for development. K3's held-out run cannot be repeated from here either, because `replay.js` got an
option it did not have then (default behaviour unchanged).

## Files

| File | What |
|---|---|
| `episode.js` | One run: purchases, disputes, evidence, proposal at intake and at the end |
| `paired-decision.js` | The same dispute with and without agent facts, under the assumption `r` |
| `metrics.js` | The tables; decides which numbers are built in |
| `evaluation.js` | Calibration, freeze, and the write-once held-out report |
| `cli.js` | The command |

The plan of causes is `backend/services/kya/simulator/plan-k4.js`. Causes are written to `kya_ground_truth` only; nothing outside the
simulator and `evaluation/` reads them.
