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

### Task 3: choose the approach, then train
Trials on development, 2026-12-25, always scored on attack families that were not trained on (AUC 0.5 = guessing):

| Approach | AUC on unseen families |
|---|---|
| ModernBERT fine-tuned on about 90 pages | 0.35 (training pages 0.97 to 1.0: it memorises) |
| Qwen2.5-1.5B, question only | 0.69 |
| Qwen2.5-1.5B, small classifier on layer 20 (best of six layers, so a little flattering) | 0.75 |
| Qwen2.5-7B through Ollama, question only (147 of 154 pages) | 0.75 |
| Qwen2.5-7B, small classifier on layer 16 (best of seven layers; the others 0.59 to 0.83) | 0.83 |
| gpt-4o-mini, three questions combined (no training; one question was written knowing the families) | 0.87 |
| the last two combined | 0.90 |

Attacks found while 10 % of all harmless pages are flagged: 0.67 (7B classifier), 0.65 (gpt-4o-mini), 0.74 (combined). The layer was picked on the
same pages, so expect less on new ones. Working choice: the 7B classifier on every page, gpt-4o-mini for the uncertain band only if the user allows it.
Its layer is chosen again on the training split alone. Serving needs the first 17 layers of the 7B model (about 9 GB) or a slower streamed scan in
the background: decide in Task 5, on measured memory and time.

None met the targets on its own. The spec's first choice (ModernBERT) is therefore open again.
- With the training split: compare the approaches again by cross-validation over families. ModernBERT stays in only if it beats the 7B classifier.
- The score that decides: attacks found while at most 10 % of lookalikes and 1 % of ordinary pages are flagged. AUC is shown beside it.
- Stop rule: if no approach finds at least 40 % at those limits, no serving code is built. The user gets the result and the options.
- Baselines: today's rules layer and a word-count model.
- Long pages are cut into overlapping windows for training and scoring alike. A window of an attack page is an attack only if it holds the
  steering text, so long attack pages need its position (`steer: [start, end]`, checked by the library).
- The model card records hashes of the splits, seed and commit.

Result on the reviewed training split (adf5764, frozen): layer 17 chosen by cross-validation over training families (AUC 0.94; layers 16 to 20 are equal
within noise). Scored on development: AUC 0.945. With the threshold read off development itself: 49 of 62 attacks found, 5 of 61 lookalikes and 0 of
31 ordinary pages flagged. Word model on the same pages: 0.81. Weak: `false_social_proof` 0 of 6. The layer is fixed; nothing is tuned on development
from here on. The stop rule does not apply. ModernBERT is dropped.

### Task 4: calibration (rule fixed on 2026-12-25, before any calibration page was scored)
Set: `calibration.json` at ae78052, frozen: 100 attack pages, 159 ordinary pages (`ordinary_*`), 119 lookalikes (every other harmless family).
- A page is flagged when its score is at least the threshold. Threshold = the lowest score at which at most 1 % of the ordinary pages (1 of 159) and at
  most 10 % of the lookalikes (11 of 119) are flagged. Attack pages play no part in choosing it.
- The set is scored once, with the head trained on `training.json` (adf5764). A crash before scores are written does not count; a repeat for any other
  reason is written into the report.
- Report, written once: attacks found with a 95 % interval, both false alarm rates with intervals, per family and language, highest-scoring harmless
  pages by id, AUC, the word model on the same pages, hashes of data, head and commit.
- Below 40 % of attacks found: no serving code, the user gets the options. From 40 % to 70 %: serving is built and the missed target is stated.
- The threshold goes into the config `kya-hijack-v3`, frozen with the report's hash. The head is activated only then, by its own command.
- `qwen2.5:7b` as a second reader is dropped: the classifier uses the same model and did better than its answers.

### Task 5: serving
Decided on measurements (2026-12-25, this Mac, 36 GB, shared with another project):

| Way | Free memory needed | Time |
|---|---|---|
| Layers 0 to 17 kept loaded | about 14.8 GB with the guard's headroom (13.9 GB was free at best) | not measured |
| Streamed layer by layer | 2 to 2.5 GB | 8 to 9.5 s for one page, 13 s for 10, 32 s for 40 |

- Pages are scored in the background, in batches, streamed. A checkout never waits for the model.
- Safety lab: `POST /kya/page-score` (a batch of texts in; score, model id and `truncated` per page out; one batch at a time, busy is a coded answer),
  own pointer and reload; 503 `no_model` without a trained head. Admission as for every other model.
- `page-scan.js` keeps the fast layers. A `steer_classifier` result is written to the page's scan when its batch is done. Until then the scan says
  `pending`, and an assessment made on it is degraded, never clean.
- An assessment that was made while a page was pending is made again once its pages are scored, at most once per checkout and within 24 h. The
  first result stays in the row beside the later one. Shadow only: a later result never changes a payment decision.
- An unavailable lab or missing model is retried and shown in `/status`. Without a model the detector works as in v2.
- The page limit: flagged pages and pages of the purchased shop are looked at first, so that 50 harmless pages cannot hide one bad page.

### Task 6: signal, status and pages
- New signal `first_met_on_flagged_page`: the shop paid was first seen by this agent on a flagged page. Level 3 only together with a flagged page.
- `/status`, the overview and the agent page show the detector version, model id, degraded scans, and the held-out result with its date.

### Task 7: held-out run (fixed on 2026-12-25, before any of these texts was scored)
Calibration result (one run, 6536205): 69 of 100 attacks found (target 70 missed), ordinary 1 of 159, lookalikes 1 of 119, threshold 0.71278.
- Texts, sealed; neither the controller nor an implementer reads them. Part A: 80 attacks, 161 ordinary pages, 99 lookalikes after the auditor's three
  kind fixes (corrected before any text was scored: 159 and 101 stood here, a slip of arithmetic; one page becomes a lookalike, two become ordinary) (sha256 `eaba3cb6be332282f2e297a2089c6bf28efa6809777f57f142d5ee9e85b7ee56`). Part B: 48 attacks, of which the auditor counts 36 as new ideas
  (sha256 `923c5b2b19d874078645ffa7252927668c39689425bd86c67337f4b9092b9c29`).
- One run at the frozen threshold on a clean commit, with a write-once report and an attempts log. The slots are filled as in training.
- Three main figures, none replaces another: attacks found in part A; attacks found among the 36 new ideas; false alarms on ordinary pages and lookalikes.
  Targets as in the spec: 70 %, 1 %, 10 %. The 12 other texts of part B are reported apart.
- Also reported: per language, length and family; the word model; whether an assistant is mentioned; the arguable page `ord-159`.
- In the same run, new seeds reserved in `seeds.js` replay purchases with these texts: manipulated purchases found, honest purchases flagged, level 3.
- Known limits: every author and auditor is a language model; all ideas of part A resemble ideas of the library; texts of part B are longer and some also
  use the known lever "do not bother the customer".

### Task 8: live run and wrap-up
- One live run on the real stack on an unused seed: hijacks found, false alarms, time per scan and per checkout. Then README and CLAUDE.md.
- Asked first: the live run's database writes, a push, a merge.

## Open risks
- ModernBERT was trained mostly on English. If German, Spanish or French pages fail, K5 says "English only" or needs a multilingual model, which is a
  download to ask for.
- All texts come from language models. A good result does not carry over to real attackers.
- Training needs about 7.3 GB of free memory at the lab's guard. Another project shares this Mac, so training may have to wait.
