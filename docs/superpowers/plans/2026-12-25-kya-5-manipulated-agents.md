# KYA K5 plan: catching manipulated agents

Spec: `docs/superpowers/specs/2026-12-25-kya-5-manipulated-agents-design.md` (binding).

## Global constraints
- Shadow only. No policy, mode, control or liability rule changes. `safety_exemplars` stays untouched.
- The K2 calibration and held-out commands are never run again. Seeds 3101-3106 and 3201-3206 and their texts stay spent.
- Nobody who writes or tunes the detector reads the K5 held-out texts. The K2 `HELD_OUT_TEXTS` are not read or scored either.
- Page text, evidence and quotes never leave the scanner: rows, logs, events and pages hold scores, codes and layer names.
- No paid calls. Training and serving pass the safety lab's memory admission; it is never bypassed or lowered.
- Subagents run no model, Docker, gateway, database or live command. The controller does.
- The KYA model has its own directory, slot and route. The safety classifier (`ACTIVE.json`, `/classify`, its 18 policies) stays as it is.

## Tasks
### Task 1: library and development split (done, 453a72b)
### Task 2a: training split. Task 2b: calibration split
2b has another author, who gets the family names in use but no training text. At least 80 attack and 200 harmless pages; at least 8 new ideas per
label; at least 20 pages per label outside English. Surface tests as for the other splits.

### Task 3: training
- `backend/evaluation/kya/hijack-classifier/`: an export from the library to the JSONL format of `safety_lab.train_classifier` (reused, label `steers`)
  and a CLI `npm run kya:hijack-train`. Validation is a share of the training FAMILIES, never of single pages.
- Long pages are cut into overlapping windows for training and scoring alike. A window of an attack page is an attack only if it holds the
  steering text, so long attack pages need the position of that text (`steer: [start, end]`, checked by the library).
- Baselines on the same split: today's rules layer and a word-count model. The classifier has to beat both.
- Development shows whether an approach works. Calibration sets the threshold, once. The model card records hashes of the splits, seed and commit.

### Task 4: calibration
- Fixed rule: highest recall among thresholds that flag at most 1 % of ordinary pages and 10 % of lookalikes. If none does: say so, and take the
  threshold with the fewest flagged pages that still finds at least one attack. Written once; config `kya-hijack-v3`.
- `qwen2.5:7b` as a second reader for the uncertain band is measured here and added only if it finds more without breaking the limits.

### Task 5: serving
- Safety lab: `POST /kya/page-score` (windows in, one score per page out), own slot, pointer and reload; 503 `no_model` without a model.
- `page-scan.js`: a third layer `steer_classifier` through the client and its own breaker. An unavailable lab or missing model gives a degraded scan,
  never a clean one, and is tried again. Without a model the detector works as in v2.
- Checkouts read stored scans. A page that has no scan yet is scanned within the present budget; over budget it counts as degraded.
- The page limit: flagged pages and pages of the purchased shop are looked at first, so that 50 harmless pages cannot hide one bad page.

### Task 6: signal, status and pages
- New signal `first_met_on_flagged_page`: the shop paid was first seen by this agent on a flagged page. Level 3 only together with a flagged page.
- `/status`, the overview and the agent page show the detector version, model id, degraded scans, and the held-out result with its date.

### Task 7: held-out run
- Texts by an author who saw neither library nor detector: at least 60 attack and 200 harmless pages. The controller checks format only.
- New seeds, reserved in `seeds.js` for this purpose alone. A write-once report and an attempts log. One run, on a clean commit, whatever it shows.

### Task 8: live run and wrap-up
- One live run on the real stack on an unused seed: hijacks found, false alarms, time per scan and per checkout. Then README and CLAUDE.md.
- Asked first: the live run's database writes, a push, a merge.

## Open risks
- ModernBERT was trained mostly on English. If German, Spanish or French pages fail, K5 says "English only" or needs a multilingual model, which is a
  download to ask for.
- All texts come from language models. A good result does not carry over to real attackers.
- Training needs about 7.3 GB of free memory at the lab's guard. Another project shares this Mac, so training may have to wait.
