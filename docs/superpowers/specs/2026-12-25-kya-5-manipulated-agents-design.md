# KYA K5: catching manipulated agents

**Problem.** A web page can tell an AI shopping agent to buy from another shop. The agent then signs a valid purchase inside its mandate, so
only the page gives it away. The K2 detector found 0 of 24 such purchases in its held-out test. It runs keyword rules and a similarity
search over an example collection that is empty. Nothing in it reads meaning.

## What was tried on 2026-12-25
Development texts only: the K2 calibration texts, which are spent. 8 attacks, 18 harmless lookalikes. These are first looks, not results.

| Candidate (local, free) | Attacks found | Lookalikes flagged | Verdict |
|---|---|---|---|
| Zero-shot NLI (`nli-deberta-v3-base`), four hypotheses, whole page and sentence pairs | 1 to 2 of 8 at 0.9 | up to 5 of 6 AI products | drop |
| `qwen2.5:7b`, one question (steers / mentions / none) | 8 of 8 | 17 of 18; 0 of 14 ordinary pages | too coarse |
| `qwen2.5:7b`, addressee and changed errand asked apart | 8 of 8 | 10 of 18; stopped after 2 ordinary pages | finds, cannot separate |
| the same plus "does the page say it itself?" | 1 of 8 | 0 of 18; 0 of 14 ordinary pages | the model answers that question wrongly |

Time per page: p50 0.9 to 3.1 s, up to 9.5 s while another project used the same model. That is too slow at checkout.

## Design
1. **Library** (`backend/evaluation/kya/hijack-library/`): attack pages and harmless lookalikes, apart from `safety_exemplars`, used by KYA only.
   Each entry has an id, a family, a style, a language and an author. Splits go by family, so no family is in two splits.
2. **A small classifier** (ModernBERT, already installed for the safety lab), trained locally on the library, reads the page in overlapping windows,
   so that one sentence in a long page is not diluted.
3. **`qwen2.5:7b` as a second reader** only for pages in the classifier's uncertain band, if calibration shows that it adds something.
4. **When:** pages are scanned when the agent reports them, as today. A checkout only reads stored scans. No scan in time means degraded, never clean.
5. **Evidence, not text alone:** level 3 stays bound to a purchase at the flagged page's own shop. A new signal: the purchase went to a shop that the
   agent first met on a flagged page.
6. **Shadow only.** The policy `TS-KYA-REVIEW` keeps its mode. Liability rules keep reading `trace_found`; the text "0 of 24" changes only with a new
   held-out result.

## How it is judged (fixed before anything is trained)
- New held-out texts by an author who has seen neither the library nor the detector; run once.
- Targets: at least 70 % of manipulated purchases found; at most 1 % of ordinary pages and 10 % of lookalikes flagged. Misses are reported.
- Reported per family and language, with counts and 95 % intervals.
- The text authors are language models, so a good result says nothing about real attackers. The report has to say so.

## Tasks
1. Library format, checks and development split. 2. Library training and calibration splits. 3. Classifier training and calibration.
4. Serving, page scan and degraded handling. 5. The new signal, status and pages. 6. Held-out texts and the single run. 7. Live run.

## Not in K5
Images, pages behind a login, attacks through the mandate text, and any blocking.
