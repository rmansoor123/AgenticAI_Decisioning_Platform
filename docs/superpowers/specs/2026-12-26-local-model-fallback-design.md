# Local open-source models, and a fallback when OpenAI has no credit — design
Asked for by the user on 2026-12-26: "you should use local or opensource models"; "yes - and also put checks that if OpenAI does not have credits we use local and open source models".

**Why.** On 2026-12-26 the OpenAI account ran out of credit (429, `credit_balance_exhausted`, type `insufficient_quota`). The client took it for a rate limit and waited 225 s for each call; safety judge, grounding, trajectory judge and entropy call OpenAI directly and only fail.

## Goals
1. Local models as the normal setting: `LLM_PROVIDER=ollama`, `LLM_MODEL=qwen2.5:7b`, and the safety layers on a local model too.
2. If OpenAI is configured and has no credit, the same call is answered by the local model at once, and later calls go there directly. OpenAI is tried again after 15 minutes (`LLM_CREDIT_RECHECK_MINUTES`), by one call only.
3. Everybody can see it: one log line at each change, the state in the health answer, and the real model name in costs, traces, caches and stored verdicts. A local answer never carries the name of an OpenAI model.

## Rules
- Out of credit is told by code or type (`insufficient_quota`, `credit_balance_exhausted`, `billing_hard_limit_reached`, status 402), never by the word 429 alone: a real rate limit waits as before. A missing, refused or revoked key is not "no credit": reported, no silent switch, except that without any key the safety layers use the local model instead of not being installed.
- If the local model cannot be reached either: the present behaviour for a failed call, at once, with one clear message. Never an invented answer.
- **Safety never gets weaker unseen.** A local answer that is malformed, cut off or late counts as "not available" as today, never as "safe". Thresholds and policies do not change. The layer status says `local model, not calibrated` until it was measured.
- Only the running platform falls back. Evaluation, calibration, benchmark and red-team scripts never do: figures of two models must not mix. They stop at once with a clear message.
- Data goes only to the local address in `OLLAMA_BASE_URL`; a fallback never goes to another paid or remote provider.
- Ollama answers one after the other: at most 2 calls at once (`LLM_LOCAL_CONCURRENCY`), a waiting line with a limit, longer time limits for local calls. Three classes share it (see below).

## Parts
- `backend/agents/core/llm-fallback.js`: tell the error, keep the state for the process, wrap an OpenAI-compatible client (`chat.completions.create`) so that callers stay as they are.
- `llm-client.js` and `llm-gateway.js` use it. `native` clients and the MarketDojo sandbox wrappers do not.
- Safety: judge, grounding, trajectory judge, entropy through one factory; `SAFETY_JUDGE_MODEL` may name a local model.
- Moderation: OpenAI's moderation has no local twin. Llama Guard (`llama-guard3:8b`, installed) stands in only for categories that really correspond, by a written table; for the others the layer says "not available", never 0.
- Reading documents from pictures needs a vision model; none is installed. It stays `unavailable`, and says why.

## Changes after the review and the first try on the real Ollama (2026-12-26)
- **No option that reloads the model.** `num_ctx` was always sent; a value other than that of the loaded model makes Ollama load it again, which starved our calls and took the model from another program. Now `num_ctx` goes out only if the user sets `LLM_LOCAL_CONTEXT_TOKENS`. `num_batch`, `num_gpu`, `main_gpu`, `num_thread` and `use_mmap` reload too, and `keep_alive` changes how long the other program keeps its model: none is sent.
- **A prompt that did not fit is never judged.** `truncate: false`; the token counts of the answer against the `context_length` of `GET /api/ps`. If Ollama does not say it (old version, or already unloaded), only an answer with fewer than 2048 tokens in all is believed; else `local_context_unknown`.
- **Late is not passed.** A layer that a policy still needed when the time of the checkpoint was over counts for a fail-closed policy (mode escalate or block) like a failed layer: the decision goes to a human. The verdict names it in `unfinished`. Layers put off for shadow policies only do not count. The time limits stay. This holds for OpenAI too: when the judge of OpenAI is late, such a policy now escalates; before, it let the decision through and only recorded the late verdict.
- **A recheck ends.** 30 s (moderation 10 s) for the whole answer with its body, then a local answer; a claim older than 60 s expires.
- **Weak local answers are "not available":** entropy with a failed sample, a policy scored twice, no claims from a rationale of more than four words.
- **Three classes in the line:** safety somebody waits for, agents, background safety (shadow policies, late verdicts, the trajectory judge). Of ten turns they get 5, 4 and 1; the background never takes the last free place. When a call runs into its time limit and nothing else was answered meanwhile, the line pauses for 30 s and waiting calls end at once (`local_paused`); then one call tries.
- **Verdicts of a local judge are marked.** The stored layer entry has `model` and `uncalibrated: true`, the policy result it scored has `uncalibrated: true`, a human label on it takes the mark over, and `rollingMetrics` (precision, auto-demotion, appeal metrics) leaves such labels out. An evaluation run with a local judge writes no `safety_eval_runs` row.
- The Command Center shows which layers a local model answers and why (chosen in the settings, no credit, no key), and apart from them the layers that do not answer.

## Changes after the second review (2026-12-26)
- **Only a finding counts against a person.** A late or failed check raises the action of a fail-closed policy; that raise is no finding (`judgedAction`). Messages: nothing is counted while a message waits for its check; the late verdict counts once, as it would have in time; a hold that comes only from a missing check never counts, with OpenAI too (before, a failed judge counted as a violation). Review and approval cases opened for that reason carry `noFinding` and are left out of the seller scores that read cases (compliance score, payout and profile checks, segmentation) until a human confirms a violation or the late verdict finds something. What a shadow policy found is a finding too: such a case counts as before this branch. If the late verdict cannot be read, its event alone says what was found. Scans take no outcome from a partial verdict, as before.
- **Shadow policies do not use up the time.** While a local model answers, or OpenAI is due for a recheck, moderation, Llama Guard, grounding and judge run after the decision for policies nobody waits for; those policies then get their whole check in the background. If only they are open, a message is not held (`decided`). With OpenAI the order and the requests stay as they were, so there a slow shadow layer can still make an enforcing judge late.
- **A held message is not let go without a judgement.** If the late check fails in a model layer that an enforcing policy needs, and the local model was the one to answer, the message stays held and gets a review case, without a flag, whatever the fail mode. If OpenAI is the judge and fails, it is as before this branch: fail-open lets the message through, fail-closed holds it. A local judge that fails before the time is over follows the fail mode too.
- **A prompt cut without a word** is noticed when the reported prompt count is below 0.9 of the least it can be: one token for each word (letters with their marks), one for three digits, nothing for signs and for `<...>`: `local_prompt_cut`. The bound must stay below the real count for every text, because a sender could else write one whose check is refused, and a policy that fails open would let it through. With the tokenizer of Qwen2.5-7B it was never above 0.90 of the real count, over each entry of the vocabulary repeated 60 times and 20,000 random mixes. The price: a cut of less than about a quarter of an English prompt is not noticed, and in Chinese, Japanese or Thai text hardly any cut. That is acceptable because Ollama 0.17.7 refuses such a prompt itself.
- **Measured on the real Ollama 0.17.7** (by the coordinator): `prompt_eval_count` was 890 for the same prompt twice, so the cached part is counted. A prompt over the context gives HTTP 400 with `truncate: false`. One judge call alone took 3.1 s, more than the 1.5 s for messages and the 2 s for final decisions: with the local model a promoted judge policy is normally late. On 24 invented texts `qwen2.5:7b` flagged 10 of 12 attacks and 0 of 12 harmless ones; that is a first impression and no calibration.
- **No claims** from a rationale are believed only up to four words (found by the word rules of Unicode, so also in Chinese, Japanese, Thai, Khmer, Lao and Burmese), at most 20 letters and no number.
- Late checks of held messages stay in the class `waited`. With the kill switch on, nothing is `unfinished`. A local model name marks a verdict as uncalibrated also without the mark.

**With OpenAI late, promoted policies now escalate.** When: a policy in mode escalate or block that fails closed (critical ones do by default) still needs a layer when the time of its checkpoint is over. Final decisions then go to REVIEW with an approval case; messages wait for the late verdict, as before; at the other agent checkpoints an escalation is recorded and stops nothing; scans try again. How often this happens is not measured. Before promoting a policy, compare the `latencyMs` of its layers in the stored verdicts with the time limit of the checkpoint. The number of partial verdicts alone does not answer it: a judge that only shadow policies want is always put off, so in shadow nearly every verdict is partial. After promoting, `unfinishedByCheckpoint` in the verdict statistics counts them.

**Limits seen with the scripts of the review.** A single call that needs more than its time limit while no other call ends looks like a hang: for 30 s every other call is refused, although the model may be healthy. More calls than the model can answer are refused after waiting (`local_busy`), the background first; a safety call somebody waits for can wait up to 120 s in a full line. The sweep turns a message that waits longer than 60 s for its check into a review case; a later verdict then sets no flag and the human decides, but a finding removes `noFinding` from the open case.

Under steady load the local model does few background checks. In a simulated hour with one background check every 2 s, 610 were done and 1190 refused; with other callers waiting, fewer. Shadow policies then collect few verdicts, so their figures from such a time are too thin to decide on a promotion.

Prompt and answer must fit together into the context of the loaded model. With 4096 tokens, a judge prompt with long content plus up to 900 tokens of answer is often refused. This is safe, but fail-closed policies then escalate and fail-open ones go unjudged. Check `context_length` in `GET /api/ps` before promoting a policy.

## Approaches
- **A. Only change the settings.** Safety layers would still call OpenAI. Rejected.
- **B. A wrapper around the client, one state for the process (chosen).**
- **C. A proxy such as LiteLLM.** One more service to run and watch. Rejected.

## Limits to state
`qwen2.5:7b` is weaker than gpt-4o-mini: it left out checks in a live run. Safety thresholds were calibrated with gpt-4o-mini. Local calls are slower, about 1.5 to 7.5 minutes for one onboarding.

Because local answers often take longer than the 2 s of a checkpoint, an enforcing fail-closed policy with a judge layer will send most decisions to a human while the local model answers. That is meant; longer limits for tiers 0, 2 and 3 are not decided.

`billing_not_active` counts as "no credit" too; it was not seen in a real answer. The guarantee against a cut prompt rests on the counts Ollama reports. One hanging call still takes its full time limit; only the ones behind it are spared.
