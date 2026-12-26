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
- The Command Center shows which layers a local model answers.

## Approaches
- **A. Only change the settings.** Safety layers would still call OpenAI. Rejected.
- **B. A wrapper around the client, one state for the process (chosen).**
- **C. A proxy such as LiteLLM.** One more service to run and watch. Rejected.

## Limits to state
`qwen2.5:7b` is weaker than gpt-4o-mini: it left out checks in a live run. Safety thresholds were calibrated with gpt-4o-mini. Local calls are slower, about 1.5 to 7.5 minutes for one onboarding.

Because local answers often take longer than the 2 s of a checkpoint, an enforcing fail-closed policy with a judge layer will send most decisions to a human while the local model answers. That is meant; longer limits for tiers 0, 2 and 3 are not decided.

`billing_not_active` counts as "no credit" too; it was not seen in a real answer. The guarantee against a cut prompt rests on the counts Ollama reports. One hanging call still takes its full time limit; only the ones behind it are spared.
