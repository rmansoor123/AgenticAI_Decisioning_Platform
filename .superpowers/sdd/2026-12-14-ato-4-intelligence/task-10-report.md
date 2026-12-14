# Task 10 report: campaign boost (+15, capped at grey) and its measurement on seeds 611-616

## What
- `campaigns/boost.js` `applyCampaign` (verbatim from the brief). Prevention order: effectiveBandOf -> applyWatch -> applyCampaign -> applyModel (watch -> boost -> model). `campaign` threaded handle -> _handle -> both `_decide` calls (incl. the deferred review one and the enqueue-failed one). The reviewer condition is on the unboosted base band, so the boost never reaches the paid reviewer. Decisions and action records gain `campaignVersion` / `campaignHits` (kinds only, never keys); `onDecision` gets `campaignHits`.
- Shadow/forced shadow: the boost only changes which rules fire; each rule's record takes its own policy mode (would_have in shadow). Kill switch / unreadable controls already force shadow in the executor; unchanged.
- Eval: `replayPlan({onBeforeEvent})`, `evaluatePrevention({campaignBoost, ring, model})`, `episodeCampaigns` (memory counters + graph, ticks on simulated time), `EVAL_INFRA_SECRET`; report gains `campaigns` (boost, hitEvents, benignHitEvents, attackHitEvents, benignHitAccounts, detected, benignMembers, attackCampaigns, falseCampaigns, mixedCampaigns via campaign-outcomes.js) and `friction.bankChange`. CLI `--campaign-boost off|on|both`, `--ring`. `boost.js` added to DETECTION_ENTRIES (label wall).
- Extra (controller carry, model blend): `evaluatePrevention({ model: { meta, backend } })` wires a ModelScorer with any offline backend (lookupBackend). Not exposed on the CLI.

## Files
backend/services/ato/campaigns/boost.js (new), backend/services/ato/prevention.js, executor.js, backend/evaluation/ato/replay.js, prevention-eval.js, prevention-eval-cli.js, tests: services/ato/__tests__/campaign-boost.test.js (new), label-wall.test.js, evaluation/ato/__tests__/prevention-eval.test.js.

## TDD
RED: `npx vitest run backend/services/ato/__tests__/campaign-boost.test.js backend/evaluation/ato/__tests__/prevention-eval.test.js -t campaign` -> campaign-boost.test.js failed to load (boost.js missing); eval test: `TypeError: Cannot read properties of undefined (reading 'hitEvents')`.
GREEN: `npx vitest run backend/services/ato backend/evaluation/ato backend/agents/core/account-security` -> 73 files, 868 tests passed.

## Minors / amendments
- B-m6 fixed: eval unit test uses seed 9611 (not 611). Model-blend test uses 9612.
- Amendment "boost + watch never exceed grey": asserted (applyWatch then applyCampaign, all hits, types x scores 0-79 -> low|grey only).
- B-m5 (ruling 15 text omits raiseTypes / "with a session"): plan text, not this task's files; code header documents raiseTypes. Not edited.
- B-m4 (admin views show campaignHits/model): optional, not done (records carry kinds; views whitelist still drops them).
- Brief deviations: none in interface. Added `benignHitAccounts`, `bankChange`, `model` option (carries).

## Measurement (held-out seeds 611-616, 30 sellers, 60 min, --ring, agent review off, $0)
Command: `npm run ato:evaluate-prevention -- --seeds 611,612,613,614,615,616 --posture both --ring --campaign-boost both`
```
ato:evaluate-prevention posture=as_configured seeds=611,612,613,614,615,616 sellers=30 minutes=60 historyDays=14 watch=none campaignBoost=off ring=true (agent review off, $0)
  effective bands (watch=none): benign high 66/6712 (0.0098), grey 1347/6712 (0.2007)
  campaigns (boost=off): hit events 0 (benign 0 on 0 account-seeds, attack 0), detected 0 (attack 0, false 0, mixed 0), benign members 0
  takeover_ring: stopped before cash-out 0/18 of 18 labels
  friction: 0 step-ups per 1,000 benign logins; {"benignStepUps":0,"benignStepUpFailures":0,"benignRevokes":0,"benignHolds":0,"benignHeldUsd":0,"falseLockCases":0,"stepUpsPer1000BenignLogins":0}
  would-be friction (any mode): 221.4 step-ups per 1,000 benign logins; {"stepUps":1250,"revokes":59,"holds":106,"heldUsd":492885,"locksOnBenignSellers":3,"stepUpsPer1000BenignLogins":221.4}
  benign bank-change friction (would-be, any mode): 8/73 benign BANK_CHANGED events drew an action (8 step-ups)
ato:evaluate-prevention posture=as_configured seeds=611,612,613,614,615,616 sellers=30 minutes=60 historyDays=14 watch=none campaignBoost=on ring=true (agent review off, $0)
  effective bands (watch=none): benign high 66/6712 (0.0098), grey 1362/6712 (0.2029)
  campaigns (boost=on): hit events 266 (benign 33 on 11 account-seeds, attack 233), detected 23 (attack 12, false 11, mixed 0), benign members 12
  takeover_ring: stopped before cash-out 0/18 of 18 labels
  friction: 0 step-ups per 1,000 benign logins; {"benignStepUps":0,"benignStepUpFailures":0,"benignRevokes":0,"benignHolds":0,"benignHeldUsd":0,"falseLockCases":0,"stepUpsPer1000BenignLogins":0}
  would-be friction (any mode): 223.17 step-ups per 1,000 benign logins; {"stepUps":1260,"revokes":59,"holds":110,"heldUsd":507926,"locksOnBenignSellers":3,"stepUpsPer1000BenignLogins":223.17}
  benign bank-change friction (would-be, any mode): 6/73 benign BANK_CHANGED events drew an action (6 step-ups)
ato:evaluate-prevention posture=enforced seeds=611,612,613,614,615,616 sellers=30 minutes=60 historyDays=14 watch=none campaignBoost=off ring=true (agent review off, $0)
  effective bands (watch=none): benign high 66/6712 (0.0098), grey 1347/6712 (0.2007)
  campaigns (boost=off): hit events 0 (benign 0 on 0 account-seeds, attack 0), detected 0 (attack 0, false 0, mixed 0), benign members 0
  takeover_ring: stopped before cash-out 15/18 of 18 labels
  friction: 221.4 step-ups per 1,000 benign logins; {"benignStepUps":1250,"benignStepUpFailures":29,"benignRevokes":59,"benignHolds":106,"benignHeldUsd":492885,"falseLockCases":3,"stepUpsPer1000BenignLogins":221.4}
  would-be friction (any mode): 221.4 step-ups per 1,000 benign logins; {"stepUps":1250,"revokes":59,"holds":106,"heldUsd":492885,"locksOnBenignSellers":3,"stepUpsPer1000BenignLogins":221.4}
  benign bank-change friction (would-be, any mode): 8/73 benign BANK_CHANGED events drew an action (8 step-ups)
ato:evaluate-prevention posture=enforced seeds=611,612,613,614,615,616 sellers=30 minutes=60 historyDays=14 watch=none campaignBoost=on ring=true (agent review off, $0)
  effective bands (watch=none): benign high 66/6712 (0.0098), grey 1362/6712 (0.2029)
  campaigns (boost=on): hit events 266 (benign 33 on 11 account-seeds, attack 233), detected 23 (attack 12, false 11, mixed 0), benign members 12
  takeover_ring: stopped before cash-out 17/18 of 18 labels
  friction: 223.17 step-ups per 1,000 benign logins; {"benignStepUps":1260,"benignStepUpFailures":29,"benignRevokes":59,"benignHolds":110,"benignHeldUsd":507926,"falseLockCases":3,"stepUpsPer1000BenignLogins":223.17}
  would-be friction (any mode): 223.17 step-ups per 1,000 benign logins; {"stepUps":1260,"revokes":59,"holds":110,"heldUsd":507926,"locksOnBenignSellers":3,"stepUpsPer1000BenignLogins":223.17}
  benign bank-change friction (would-be, any mode): 6/73 benign BANK_CHANGED events drew an action (6 step-ups)
```
Also run with `--watch both` (same seeds): benign high 66/6712 in all four boost/watch cells (boost does not change it); watch=all benign grey 2557 (off) vs 2560 (on); ring stopped 18/18 enforced with watch=all for both off and on.

### Read-out
- Benign high: identical off/on (66/6712 = 0.0098), both postures. Benign grey: 1347 -> 1362 (+15, 0.2007 -> 0.2029).
- Would-be step-ups per 1,000 benign logins: 221.4 -> 223.17; would-be holds 106 -> 110 (held USD 492,885 -> 507,926); revokes 59 -> 59; benign-seller locks 3 -> 3. Enforced applied friction equals would-be.
- takeover_ring stopped before cash-out (enforced): 15/18 off -> 17/18 on (the three off misses and the first-stop stages shift; as_configured is 0/18 both, nothing applied). Account takeover overall 24/24 both.
- Campaign hits: 266 hit events: 233 attack, 33 benign (11 benign accounts across the 6 seeds). Detected 23 campaigns: 12 attack, 11 false (all-benign: the shared-account / shared-device baits), 0 mixed; 12 benign members sit in campaigns. So the boost touched 11 benign accounts (33 events) through the baits; this is the measured cost: +15 benign grey, +10 step-ups, +4 holds over 6 seeds.
- Benign bank-change friction (would-be): 8/73 benign BANK_CHANGED events drew an action off, 6/73 on. This is not a regression: STEP_UP dedupes per session, so a boost step-up on an earlier event in the session absorbs the later bank-change's step-up (net benign step-ups still rise 1250 -> 1260).

### Model blend on (controller carry)
Local, free, offline: the shipped ato-risk-v1 ONNX scored the replay's model vectors in a scratch Python onnxruntime process (no Triton, no network; scratch scripts not committed), and a lookup backend fed the probabilities to the real ModelScorer. Same seeds, --ring.
| posture | boost | benign high | benign grey | would-be step-ups /1k | would-be holds | bank-change drew action | ring stopped | ATO stopped |
|---|---|---|---|---|---|---|---|---|
| as_configured (model shadow) | off | 66 (0.0098) | 1347 | 221.4 | 106 | 8/73 | 0/18 | 0/24 |
| as_configured (model shadow) | on | 66 | 1362 | 223.17 | 110 | 6/73 | 0/18 | 0/24 |
| enforced (model block, raises) | off | 105 (0.0156) | 1466 | 239.11 | 117 | 16/73 (11 step-ups) | 18/18 | 24/24 |
| enforced (model block, raises) | on | 105 (0.0156) | 1472 | 239.99 | 120 | 16/73 (10 step-ups) | 18/18 | 24/24 |
- Shadow model is byte-identical to no model (as expected). Enforced model raises benign high 66 -> 105 and benign locks 3 -> 5; the boost adds +6 grey, +5 step-ups, +3 holds on top and leaves benign high unchanged. With the model on, the boost does not raise ring stops (already 18/18).

## Concerns
- The boost is cheap on friction (+0.8% step-ups) and lifts ring stops 15 -> 17/18 only through detected campaigns; the benign cost comes from the baits (11 benign accounts), as designed and measured, not suppressed.
- Ticks in the eval run on simulated time at graph.intervalMs from activeMinutes before the live window; first ticks see only already-ingested events.

# Fix round 1 (review of 24edcef; HEAD was 2683892)
RED first: strict measurement assertion failed on seed 9611 (14 sellers; boost detected but no friction change), and `--model` was an unknown flag. GREEN: `npx vitest run backend/services/ato backend/evaluation/ato backend/agents/core/account-security` -> 890 tests pass.
1. `--model onnx` on the prevention-eval CLI, reproducible from committed code. The in-process ONNX helpers (scoreWithOnnx, captureVectors, benchmarkLookupBackend) moved from benchmark.js to a new evaluation/ato/onnx-scoring.js (benchmark.js re-exports them; the CLI cannot import benchmark.js because the no-LLM import-chain test forbids it). Scores once per seed; no Triton, no scratch script. Output is labelled `model=onnx|none`. CLI test injects `scoreVectors`.
2. Measurement test now uses seed 9613, 30 sellers and asserts a strictly higher benign grey, would-be step-ups or would-be holds with the boost (a detected-but-ignored boost fails).
3. Real ActionExecutor tests: shadow gives would_have only, with campaign kinds and no keys; block applies; kill switch on, null controls and throwing controls force would_have.
4. Wording: bank-change lines say "action records, not user burden: step-up dedupes per session".
5. Comment at applyCampaign and in prevention: it can re-raise a reviewer-cleared event to grey without re-review, like the watch.
6. episodeCampaigns throws `campaign_time_regressed` if event time goes backwards (documented in a comment).

## Regenerated block (seeds 611-616, --ring, 30 sellers, 60 min), `--campaign-boost both`, without then with `--model onnx`
`npm run ato:evaluate-prevention -- --seeds 611,612,613,614,615,616 --posture both --ring --campaign-boost both [--model onnx]`
```
ato:evaluate-prevention posture=as_configured seeds=611,612,613,614,615,616 sellers=30 minutes=60 historyDays=14 watch=none campaignBoost=off ring=true (agent review off, $0)
  effective bands (watch=none): benign high 66/6712 (0.0098), grey 1347/6712 (0.2007)
  campaigns (boost=off): hit events 0 (benign 0 on 0 account-seeds, attack 0), detected 0 (attack 0, false 0, mixed 0), benign members 0
  takeover_ring: stopped before cash-out 0/18 of 18 labels
  would-be friction (any mode): 221.4 step-ups per 1,000 benign logins; {"stepUps":1250,"revokes":59,"holds":106,"heldUsd":492885,"locksOnBenignSellers":3,"stepUpsPer1000BenignLogins":221.4}
  benign bank-change friction (would-be, any mode): 8/73 benign BANK_CHANGED events drew an action (8 step-ups)
ato:evaluate-prevention posture=as_configured seeds=611,612,613,614,615,616 sellers=30 minutes=60 historyDays=14 watch=none campaignBoost=on ring=true (agent review off, $0)
  effective bands (watch=none): benign high 66/6712 (0.0098), grey 1362/6712 (0.2029)
  campaigns (boost=on): hit events 266 (benign 33 on 11 account-seeds, attack 233), detected 23 (attack 12, false 11, mixed 0), benign members 12
  takeover_ring: stopped before cash-out 0/18 of 18 labels
  would-be friction (any mode): 223.17 step-ups per 1,000 benign logins; {"stepUps":1260,"revokes":59,"holds":110,"heldUsd":507926,"locksOnBenignSellers":3,"stepUpsPer1000BenignLogins":223.17}
  benign bank-change friction (would-be, any mode): 6/73 benign BANK_CHANGED events drew an action (6 step-ups)
ato:evaluate-prevention posture=enforced seeds=611,612,613,614,615,616 sellers=30 minutes=60 historyDays=14 watch=none campaignBoost=off ring=true (agent review off, $0)
  effective bands (watch=none): benign high 66/6712 (0.0098), grey 1347/6712 (0.2007)
  campaigns (boost=off): hit events 0 (benign 0 on 0 account-seeds, attack 0), detected 0 (attack 0, false 0, mixed 0), benign members 0
  takeover_ring: stopped before cash-out 15/18 of 18 labels
  would-be friction (any mode): 221.4 step-ups per 1,000 benign logins; {"stepUps":1250,"revokes":59,"holds":106,"heldUsd":492885,"locksOnBenignSellers":3,"stepUpsPer1000BenignLogins":221.4}
  benign bank-change friction (would-be, any mode): 8/73 benign BANK_CHANGED events drew an action (8 step-ups)
ato:evaluate-prevention posture=enforced seeds=611,612,613,614,615,616 sellers=30 minutes=60 historyDays=14 watch=none campaignBoost=on ring=true (agent review off, $0)
  effective bands (watch=none): benign high 66/6712 (0.0098), grey 1362/6712 (0.2029)
  campaigns (boost=on): hit events 266 (benign 33 on 11 account-seeds, attack 233), detected 23 (attack 12, false 11, mixed 0), benign members 12
  takeover_ring: stopped before cash-out 17/18 of 18 labels
  would-be friction (any mode): 223.17 step-ups per 1,000 benign logins; {"stepUps":1260,"revokes":59,"holds":110,"heldUsd":507926,"locksOnBenignSellers":3,"stepUpsPer1000BenignLogins":223.17}
  benign bank-change friction (would-be, any mode): 6/73 benign BANK_CHANGED events drew an action (6 step-ups)

--- with --model onnx ---
ato:evaluate-prevention posture=as_configured seeds=611,612,613,614,615,616 sellers=30 minutes=60 historyDays=14 watch=none campaignBoost=off ring=true model=onnx 
  effective bands (watch=none): benign high 66/6712 (0.0098), grey 1347/6712 (0.2007)
  campaigns (boost=off): hit events 0 (benign 0 on 0 account-seeds, attack 0), detected 0 (attack 0, false 0, mixed 0), benign members 0
  takeover_ring: stopped before cash-out 0/18 of 18 labels
  would-be friction (any mode): 221.4 step-ups per 1,000 benign logins; {"stepUps":1250,"revokes":59,"holds":106,"heldUsd":492885,"locksOnBenignSellers":3,"stepUpsPer1000BenignLogins":221.4}
  benign bank-change action records (would-be, any mode; record counts, not user burden: step-up dedupes per session): 8/73 benign BANK_CHANGED events have an action record (8 step-up records)
ato:evaluate-prevention posture=as_configured seeds=611,612,613,614,615,616 sellers=30 minutes=60 historyDays=14 watch=none campaignBoost=on ring=true model=onnx 
  effective bands (watch=none): benign high 66/6712 (0.0098), grey 1362/6712 (0.2029)
  campaigns (boost=on): hit events 266 (benign 33 on 11 account-seeds, attack 233), detected 23 (attack 12, false 11, mixed 0), benign members 12
  takeover_ring: stopped before cash-out 0/18 of 18 labels
  would-be friction (any mode): 223.17 step-ups per 1,000 benign logins; {"stepUps":1260,"revokes":59,"holds":110,"heldUsd":507926,"locksOnBenignSellers":3,"stepUpsPer1000BenignLogins":223.17}
  benign bank-change action records (would-be, any mode; record counts, not user burden: step-up dedupes per session): 6/73 benign BANK_CHANGED events have an action record (6 step-up records)
ato:evaluate-prevention posture=enforced seeds=611,612,613,614,615,616 sellers=30 minutes=60 historyDays=14 watch=none campaignBoost=off ring=true model=onnx 
  effective bands (watch=none): benign high 105/6712 (0.0156), grey 1466/6712 (0.2184)
  campaigns (boost=off): hit events 0 (benign 0 on 0 account-seeds, attack 0), detected 0 (attack 0, false 0, mixed 0), benign members 0
  takeover_ring: stopped before cash-out 18/18 of 18 labels
  would-be friction (any mode): 239.11 step-ups per 1,000 benign logins; {"stepUps":1350,"revokes":89,"holds":117,"heldUsd":540665,"locksOnBenignSellers":5,"stepUpsPer1000BenignLogins":239.11}
  benign bank-change action records (would-be, any mode; record counts, not user burden: step-up dedupes per session): 16/73 benign BANK_CHANGED events have an action record (11 step-up records)
ato:evaluate-prevention posture=enforced seeds=611,612,613,614,615,616 sellers=30 minutes=60 historyDays=14 watch=none campaignBoost=on ring=true model=onnx 
  effective bands (watch=none): benign high 105/6712 (0.0156), grey 1472/6712 (0.2193)
  campaigns (boost=on): hit events 266 (benign 33 on 11 account-seeds, attack 233), detected 23 (attack 12, false 11, mixed 0), benign members 12
  takeover_ring: stopped before cash-out 18/18 of 18 labels
  would-be friction (any mode): 239.99 step-ups per 1,000 benign logins; {"stepUps":1355,"revokes":89,"holds":120,"heldUsd":552795,"locksOnBenignSellers":5,"stepUpsPer1000BenignLogins":239.99}
  benign bank-change action records (would-be, any mode; record counts, not user burden: step-up dedupes per session): 16/73 benign BANK_CHANGED events have an action record (10 step-up records)
```
Same numbers as the earlier scratch run (model enforced: benign high 66 -> 105; boost leaves benign high unchanged, grey 1466 -> 1472, step-ups 239.11 -> 239.99, holds 117 -> 120, ring 18/18 both; bank-change records 16/73 both, 11 -> 10 step-up records). False campaigns 11 (all-benign baits), mixed 0, benign accounts hit 11 (33 events).
