# Seller risk S3 — measured detection: who to look at first

Status: stage S3 of the direction the user chose on 2026-12-25 ("keep building 1-4"; 2026-12-26 "keep building and complete all").

## Why
The honest decision (S1, S2) approves only what is confirmed. Without a provider that is nobody, so every seller waits for a person, in no order. The present score does not separate fraudsters from honest sellers (baseline: 7.1 % against 8.0 % approved). A reviewer needs to know whom to look at first, and why.

## Goals
1. A review priority for each assessed seller: `high`, `normal` or `low`, with the reasons in plain sentences.
2. Points taken from measurements on simulated sellers, visible in one file, never from the language model.
3. One honest measurement on sellers that nobody has looked at (seeds 5201-5206).

## Non-goals
No approval, rejection, block or status change (S4, the user's decision). No change of the present score, prompts or policies. No black-box model: with invented data it would learn the simulator. Nothing about real fraudsters is claimed.

## Approaches
- **A. A trained model over all fields.** Highest figure on paper, learns the word lists of the simulator, cannot be explained. Rejected.
- **B. Additive points for each finding, estimated as rounded log-likelihood ratios (chosen).** Every point can be read, argued about and changed.
- **C. Points set by hand.** Simple, but nobody knows whether they help. Used as the comparison.

## Design
**Findings** (`detection/findings.js`, pure): codes only, from the stored checks, links and duplicates: each contradicted check with its reason, each confirmed check, `linked_to_blocked`, `near_blocked`, strong links to several sellers, shared contact details, a crowd. Never a finding: country, nationality, kind of name, language, foreign document, what the seller claims, an unknown check. Unknown gives 0 points and is said: `basedOn` lists how many of the checks gave an answer.

**Points** (`detection/points-v1.json`, frozen, with the hash of the code that made it): one whole number for each finding, 10 points = ten times as likely among fraudsters, smoothed, capped at 20. A contradiction never gives fewer than 0 and a confirmation never more than 0. Findings that say the same thing (duplicate e-mail and shared e-mail link) count once, the stronger one. A finding seen fewer than 20 times in development gets its hand-set value and is marked so. So does a finding that only one class has in development: it shows how the simulator is built, not what it is worth.

**Priority** (`detection/priority.js`, version `seller-priority-v1`): the sum and two limits, fixed on the development seeds: `high` holds at most 15 % of the honest sellers, with a margin: the lowest limit at which also the upper end of the 95 % interval, each seed scored with the points of the others, is at most 15 %. `low` may hold at most 10 % of the fraudsters; if no limit does that, nobody is `low`. With fewer than two answered checks and no link finding the priority is `normal` with the note `too_little_known`, never `low`. A sanctions list match is always `high`, by a rule of its own and not by points: most matches are namesakes, but it has to be looked at first.

**Recorded** as `data.reviewPriority` with version, time, points for each finding and priority, beside the honest assessment and after links are known; again when either is renewed. Best effort, never waited for. Out of prompts, agent tools and whole-row answers like `honestAssessment`.

**Measurement** (`evaluation/seller-risk/detection/`): simulator of S1 with links of S2, sellers in order of sign-up.
- Development seeds 5401-5406, as often as needed. Held out: 5201-5206, once, by the controller, after code, points and limits are committed; the command refuses a second run and any change of the frozen files.
- Two settings: no provider (today) and simulated provider. Comparison: present score, hand-set points, order of arrival.
- **Targets, set now, for the setting with the simulated provider:** (1) reviewing the first quarter of the queue finds at least 60 % of the fraudsters (order of arrival: 25 %); (2) at most 15 % of honest sellers are `high`; (3) no country has a share of honest `high` more than 10 points above the average, where at least 40 honest sellers are there. For the setting without a provider the figures are reported without a target.
- Intervals of 95 %, resampled by seed. Also by kind of fraud and of honest lookalike, and how many get `too_little_known`. A missed target is reported as missed.

**Page:** the seller page shows the priority with its reasons; the list of sellers to review can be sorted by it, a possible match on a sanctions list before all others. Its standard order, and the order of equal ones, is the time of sign-up. Since when a seller waits for a review is not stored: a profile lock, a change of status or a new submission can put a seller of long ago under review today, so the page claims no waiting time. Sellers whose evaluation failed are not in the list; their number is told.

## Limits to state
The points come from a simulator whose rates are assumptions; they show that the method works, not how well it finds real fraud. They have to be estimated again from decided real cases (S4).

## Decisions that belong to the user
Whether the priority orders the real review queue by itself, and anything that acts on it.

## Changes after the first development run (2026-12-26, before any held-out run)
The margin of `high`, hand-set points for one-class findings and the rule for sanctions matches were added after the development figures were seen. The targets did not change.

Set after the review of the second development run, before the held-out run; no point, limit or target changed:
- **Three more comparisons, without a target**, with frozen points and limits: (a) `business_register_inactive` and `business_not_verified` at 0; (b) `linked_to_blocked`, `near_blocked` and `strong_links_several` at 0; (c) all five at 0. They show how much rests on findings that only simulated fraudsters have. First quarter on the development seeds: 291, 284 and 267 of 443 (all points: 308).
- **Without a provider** the main figure is the average over the ties; the figure by order of arrival stands beside it.
- **Too little known** is also noted when no check answered and the only finding has 0 points. The priority does not change.
- **More limits to state:** no rate of the simulator depends on the country, so the target by country says nothing about real providers; the present score does not see the provider's answers; intervals from six seeds are too narrow (about 86 to 88 % instead of 95 %); honest people with a foreign document or a changed name are expected to be hit harder.
- **A failed held-out run** leaves a line with time, commit and code, without a figure. The line has to be committed before another try.
