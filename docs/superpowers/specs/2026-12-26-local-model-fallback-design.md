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
- Ollama answers one after the other: at most 2 calls at once (`LLM_LOCAL_CONCURRENCY`), a waiting line with a limit, longer time limits for local calls, safety calls before others.

## Parts
- `backend/agents/core/llm-fallback.js`: tell the error, keep the state for the process, wrap an OpenAI-compatible client (`chat.completions.create`) so that callers stay as they are.
- `llm-client.js` and `llm-gateway.js` use it. `native` clients and the MarketDojo sandbox wrappers do not.
- Safety: judge, grounding, trajectory judge, entropy through one factory; `SAFETY_JUDGE_MODEL` may name a local model.
- Moderation: OpenAI's moderation has no local twin. Llama Guard (`llama-guard3:8b`, installed) stands in only for categories that really correspond, by a written table; for the others the layer says "not available", never 0.
- Reading documents from pictures needs a vision model; none is installed. It stays `unavailable`, and says why.

## Approaches
- **A. Only change the settings.** Safety layers would still call OpenAI. Rejected.
- **B. A wrapper around the client, one state for the process (chosen).**
- **C. A proxy such as LiteLLM.** One more service to run and watch. Rejected.

## Limits to state
`qwen2.5:7b` is weaker than gpt-4o-mini: it left out checks in a live run. Safety thresholds were calibrated with gpt-4o-mini. Local calls are slower, about 1.5 to 7.5 minutes for one onboarding.
