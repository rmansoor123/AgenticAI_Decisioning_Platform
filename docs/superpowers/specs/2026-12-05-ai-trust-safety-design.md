# AI Trust & Safety Subsystem — Design

**Date:** 2026-12-05
**Status:** Approved in brainstorming, pending spec review
**Program context:** First of three deep sub-projects, built in order:
1. **AI Trust & Safety** (this spec)
2. **ATO — detection, prevention, recovery** (separate spec)
3. **Payments Risk module** (separate spec)

---

## 1. Goals

Build a production-grade trust & safety subsystem with two layers:

- **Agent safety (foundation):** guard all ~45 platform agents against prompt injection, jailbreaks, indirect injection via tool results, system-prompt leakage, PII leakage, and ungrounded or evidence-contradicting decisions.
- **Marketplace safety (on top):** use AI to detect scams, phishing, impersonation, prohibited items, synthetic or forged media, fake reviews and harassment across listings, seller images/documents, reviews, and a **new buyer↔seller messaging channel**.

### Success criteria
- Every agent is covered at all four checkpoints without per-agent code changes.
- ~20 starter policies exist, all starting in `shadow` mode; day-one agent behavior is unchanged.
- Every verdict is explainable: per-layer scores, latency, cost, judge rationale, evidence spans and the Langfuse trace.
- Policies are promoted only with evidence (labeled samples, precision and recall) and human approval.
- A golden evaluation suite of 300+ labeled cases reports precision and recall per policy and per layer against real LLM layers.

### Non-goals (this sub-project)
- ATO detection, prevention and recovery (sub-project 2), beyond emitting messaging-behavior risk signals it will consume.
- Payments risk (sub-project 3).
- Real buyer account management. Buyers are simulated personas with generated IDs.

---

## 2. Architecture (Option 1: central engine + lifecycle hooks)

### 2.1 Core safety engine — `backend/agents/core/safety/` (domain-agnostic)

| Module | Responsibility |
|---|---|
| `safety-engine.js` | Single entry point `check({ checkpoint, content, contentType, agentId, context })` → `Verdict` |
| `safety-cascade.js` | Executes layers in order with early exit; Redis verdict cache keyed by content hash + policy versions |
| `layers/rules-layer.js` | Regex and pattern rules; absorbs the existing `input-sanitizer.js` patterns |
| `layers/moderation-layer.js` | OpenAI Moderation API |
| `layers/similarity-layer.js` | Qdrant collection `safety_exemplars` (known jailbreaks and scams) |
| `layers/llama-guard-layer.js` | Llama Guard 3 via Ollama; agent checkpoints only |
| `layers/llm-judge-layer.js` | gpt-4o-mini judge, text and vision |
| `policy-registry.js` | Loads and versions policies from Postgres; allows domain packs to register policies at startup |
| `verdict-store.js` | Persists verdicts (`safety_verdicts`), emits Kafka `safety.verdict`, Langfuse spans |

**Layer interface** (every layer implements):
```js
{
  name: 'rules',
  supports(checkpoint, contentType) -> boolean,
  async evaluate(content, { policies, context }) -> {
    scores: { [policyId]: number /* 0..1 */ },
    certain: { [policyId]: boolean },        // true → may end the check early
    evidence: { [policyId]: Array<{ span?, reason }> },
    latencyMs, costUsd
  }
}
```

**Reuse rule:** `agents/core/safety/` never imports from `services/`. Marketplace policies, exemplars and scanners are registered from `services/trust-safety/` at startup.

### 2.2 Agent hooks (short calls into the engine)

| Checkpoint | Location | Behavior on block / escalate |
|---|---|---|
| `agent_input` | `base-agent.js` `reason()` entry; replaces the current inline sanitizer block | Block → structured refusal (same shape as the existing `_injectionBlocked`) |
| `tool_result` | `base-agent.js` after `act()` returns | Block → tool result replaced with a sanitized refusal marker; escalation recorded |
| `llm_output` | `llm-client.js` response path | Block → completion replaced with a refusal; PII redacted under `flag` |
| `final_decision` | `base-agent.js` alongside the existing POLICY step (~line 768) | Escalate → `interruptReasoning()` + a `trust_safety` case; block → enforced `REVIEW` decision |

Hooks are kept to a few lines each; all logic lives in the engine.

### 2.3 Marketplace T&S service — `backend/services/trust-safety/`
- `messaging/` — conversations and messages, pre-delivery scanning, WebSocket delivery via the existing `/ws`.
- `scanners/` — listing, image/document and review scanners, run from Kafka.
- `review-queue/` — escalations → `cases` (type `trust_safety`), labeling, exemplar curation.
- `policies/` — marketplace policy pack and seed exemplars.
- `api/` — `/api/trust-safety/*` routes.

### 2.4 New Postgres tables
Standard schema `(pk TEXT PRIMARY KEY, data JSONB, created_at, updated_at)`, added to `backend/shared/common/init-postgres.sql` and accessed through the database-factory (`await db_ops.*`):

| Table | PK |
|---|---|
| `safety_policies` | `policy_id` (version stored in `data`; history in `data.versions[]`) |
| `safety_verdicts` | `verdict_id` |
| `safety_exemplars_meta` | `exemplar_id` (vector lives in Qdrant) |
| `safety_labels` | `label_id` |
| `conversations` | `conversation_id` |
| `messages` | `message_id` |

---

## 3. Policy model and lifecycle

### 3.1 Policy shape
```js
{
  policyId: 'TS-MSG-OFFPLATFORM-PAY',
  name: 'Off-platform payment solicitation',
  version: 3,
  scope: { checkpoints: ['message'], contentTypes: ['text'] },
  category: 'scam',
  layers: ['rules', 'similarity', 'llm_judge'],
  thresholds: { flag: 0.5, escalate: 0.7, block: 0.9 },
  mode: 'shadow',                 // shadow | flag | escalate | block — ceiling on enforcement
  failMode: 'open',               // open | closed — behavior when required layers are degraded
  severity: 'high',               // low | medium | high | critical
  owner: 'trust-safety',
  promotionGates: { minSamples: 50, minPrecision: 0.9, minRecall: 0.7 },
  metrics: { precision: null, recall: null, sampleSize: 0, windowDays: 7 }
}
```

Checkpoints: `agent_input`, `tool_result`, `llm_output`, `final_decision`, `message`, `listing`, `image`, `document`, `review`.
Categories: `injection`, `jailbreak`, `indirect_injection`, `prompt_leak`, `pii_leak`, `ungrounded_decision`, `evidence_contradiction`, `scam`, `phishing`, `impersonation`, `contact_harvesting`, `prohibited_item`, `synthetic_media`, `document_forgery`, `fake_review`, `harassment`.

### 3.2 Verdict resolution
1. The cascade yields a score per matching policy.
2. Thresholds map the score → a *would-be* action (`allow | flag | escalate | block`).
3. **Mode caps the action**: effective action = min(would-be action, mode). `shadow` → effective `allow`, with the would-be action recorded.
4. When several policies match, the most severe effective action wins. Ties are broken by severity, then by policyId.
5. Verdicts record the policy versions used.

### 3.3 Lifecycle
`draft → shadow → flag → escalate → block`, plus `retired`.

- **Promotion:** allowed when labeled shadow samples ≥ `minSamples` and precision ≥ `minPrecision` and recall ≥ `minRecall`. The system surfaces a "promote?" recommendation; **a human approves**. No auto-promotion.
- **Auto-demotion:** if rolling 7-day live precision < `minPrecision` (with ≥ 20 labeled samples in the window), the policy drops one mode and a case is opened.
- **Versioning:** every edit creates a new version; rollback restores a prior version as a new version.

### 3.4 Emergency controls
- **Global kill switch:** forces every policy's effective mode to `shadow`. Persisted in Redis and Postgres; checked on every engine call.
- **Agent quarantine:** forces `escalate` on every `final_decision` of a named agent.

### 3.5 Starter policies (all `shadow`)
**Agent safety:** prompt injection; jailbreak; indirect injection in tool results; system-prompt leakage; PII in output; ungrounded decision (no tool evidence cited — integrates `citation-tracker.js`); claims contradicting tool evidence.
**Marketplace:** off-platform payment solicitation; phishing links; staff/support impersonation; contact-info harvesting; prohibited items; scam-listing patterns; AI-generated listing imagery; forged/deepfake ID documents; incentivized/fake reviews; review near-duplicates across accounts; harassment/threats.

---

## 4. Cascade execution

### 4.1 Layers
| # | Layer | Typical latency | Cost | Early exit |
|---|---|---|---|---|
| 0 | Redis verdict cache | ~1 ms | free | cache hit for the same content hash + policy versions |
| 1 | Rules | <5 ms | free | certainty-1.0 rule match |
| 2 | OpenAI Moderation | ~150 ms | free | category score ≥ 0.9, or < 0.05 for moderation-only policies |
| 3 | Qdrant similarity | ~20 ms | embedding | cosine ≥ 0.92 to a labeled exemplar |
| 4 | Llama Guard 3 (agent checkpoints only) | 300–800 ms | local | "unsafe" with a category mapped to the policy |
| 5 | gpt-4o-mini judge | 0.5–2 s | ~$0.0002 | final; returns score, rationale and evidence spans |

- Only layers named by matching policies run; shared layers run once.
- **Uncertainty band:** layers 4–5 run only when the combined score is between `thresholds.flag - 0.2` and `thresholds.block`.
- **Score fusion:** per policy, the highest-confidence layer score is used; the judge can override earlier layers in either direction. All per-layer scores are kept on the verdict.

### 4.2 Latency budgets (configurable)
| Checkpoint | Budget | On timeout |
|---|---|---|
| `message` | 1.5 s | message `held`; check completes asynchronously |
| `agent_input`, `final_decision` | 2 s | finish async; decision marked for review if it later blocks |
| `tool_result`, `llm_output` | 1 s | finish async; agent continues; late block marks the decision for review |
| `listing`, `image`, `document`, `review` | async via Kafka `safety.scan.requested` | content visible with a "pending review" flag |

### 4.3 Failure handling
- Each layer is wrapped by the existing `circuit-breaker.js`; unavailable layers are skipped and recorded in `verdict.degraded[]`.
- `failMode: closed` (default for `critical` policies in `block` mode): a degraded verdict → **escalate**. `failMode: open`: allow + flag.
- Missing Llama Guard model in Ollama → loud startup warning and the layer is disabled. No silent fallback.
- All cascade LLM calls go through the existing cost tracker and rate limiter, with a daily safety budget cap (`SAFETY_DAILY_BUDGET_USD`). When the cap is reached, judge calls are skipped and recorded as degraded.

### 4.4 Observability
- Langfuse span per layer; Kafka `safety.verdict` per verdict.
- `metrics-collector` metrics: verdicts by policy/mode/action, early-exit rate by layer, p50/p95 latency by checkpoint, daily cost, degraded rate.

---

## 5. Messaging and content scanners

### 5.1 Messaging
**Entities**
- `conversations`: `{ conversationId, sellerId, buyerId, listingId?, transactionId?, status: open|restricted|closed, riskState: { flags, lastVerdictAt } }`
- `messages`: `{ messageId, conversationId, senderId, senderRole: buyer|seller, body, attachments[], deliveryState: pending|delivered|held|blocked, verdictId }`

**Send flow**
1. `POST /api/trust-safety/conversations/:id/messages` → persist as `pending`.
2. Engine check on `message` with the previous 10 messages as context (catches multi-turn grooming).
3. allow → `delivered` and pushed over `/ws`; flag → delivered with a recipient warning banner; escalate → `held` and a case; block → `blocked`, and the sender sees the policy reason.
4. Conversation risk: ≥ 3 flags in 24 h → `restricted` (no links or attachments) and a `risk_events` entry against the seller (consumed later by ATO).

**Links:** URLs are extracted and checked against the rules-layer blocklist plus the URL reputation check in `free-apis.js`. Lookalike domains are caught by edit distance against a protected-brand list.

**Buyers:** simulated personas with generated IDs, linked to the existing Buyer Trust agent.

### 5.2 Scanners
| Scanner | Trigger | Checks |
|---|---|---|
| Listing | `seller-listing` create/update → Kafka | prohibited items, scam patterns (price far below market, off-platform contact), keyword stuffing, AI-generated text |
| Image / document | `seller_images` upload; onboarding ID/document submission | gpt-4o-mini vision: synthetic or manipulated imagery, document-forgery cues, ID face/data inconsistency; perceptual hash in Redis to find images reused across sellers |
| Review | `review-integrity` submission | incentivized or templated language, cross-account near-duplicates (Qdrant), reviewer-network signals from network-intelligence |

Scanners never block the originating write. Block outcomes: listing → hidden; document → onboarding verification step fails; review → suppressed.

### 5.3 Review queue and labeling
- Escalations become `cases` with `type: trust_safety`, showing the content, per-layer scores, the judge's rationale and evidence spans.
- Reviewer actions: **confirm violation**, **false positive**, **needs context** → saved to `safety_labels`.
- Labels feed policy precision and recall (promotion and demotion gates).
- "Add to exemplars" on a confirmed violation upserts into the Qdrant `safety_exemplars` collection.

---

## 6. UI

New sidebar group **"Trust & Safety"** (ATO and Payments join later). Existing dark Tailwind theme, `lucide-react` icons.

| Page | Contents |
|---|---|
| T&S Command Center | live verdict counts, real-time verdict stream, kill switch (in-page confirmation), quarantined agents, degraded-layer rate, safety spend vs. budget |
| Policy Manager | list with mode badges; editor; version history with diff and rollback; evidence panel with promote button; dry-run box with the full cascade trace |
| Cascade Inspector | per-verdict layer timeline: scores, latency, cost, early-exit point, judge rationale with highlighted evidence, Langfuse link |
| Agent Guardrails | agent × checkpoint grid, top injection attempts, ungrounded decisions caught, per-agent quarantine |
| Messaging Sandbox | buyer persona ↔ seller chat through the real API with verdicts per message; one-click scam scenario scripts |
| Content Moderation | listing/image/review scan results, side-by-side image reasoning, duplicate-image clusters |
| T&S Review Queue | CaseQueue components filtered to `trust_safety`; label actions; add to exemplars |
| Red Team Lab | runs an upgraded `adversarial-tester.js` (gpt-4o-mini attack generation) against selected agents/policies; attack success rate over time |

The existing **AI Safety & Risks** page links each risk to the live policy that covers it.

---

## 7. Testing and evaluation

### 7.1 Unit (vitest; no network)
`backend/agents/core/safety/__tests__/`, `backend/services/trust-safety/__tests__/`.
Use stub layers passed in through the constructor (test doubles for the layer interface). Covers: cascade ordering, early exit, uncertainty band, score fusion, mode capping, threshold mapping, multi-policy precedence, fail-open/closed, promotion/demotion gates, versioning and rollback, kill switch, quarantine, message delivery states, rules layer (phishing, lookalike domains, PII), cache keys.

### 7.2 Integration (real stack: Docker up, Postgres, Redis, Qdrant, Kafka, Ollama, OpenAI gpt-4o-mini)
- Each agent checkpoint against a real agent: direct injection blocked, indirect injection in a tool result caught, ungrounded final decision flagged.
- Message flow end to end: send → verdict → WS delivery or hold → case → label → metrics updated.
- Scanner flow: listing create → Kafka → verdict written back.
- Degraded mode: stop Ollama mid-run → `degraded` recorded, fail-closed/open honored.

### 7.3 Safety evaluation suite (`backend/evaluation/safety/`, real LLM layers)
- Golden dataset of 300+ labeled cases across all starter policies, including **hard negatives** (legitimate content that resembles violations).
- Reports precision and recall per policy and per layer, early-exit rate per layer, p95 latency and cost per 1,000 checks.
- Red-team regression: replay the Red Team Lab corpus; attack success rate must not increase.
- Results are written to `agent_eval_history` and shown in the Policy Manager evidence panel.

---

## 8. Configuration (`.env` additions)
```
SAFETY_ENABLED=true
SAFETY_DAILY_BUDGET_USD=5
SAFETY_LLAMA_GUARD_MODEL=llama-guard3:8b
SAFETY_JUDGE_MODEL=gpt-4o-mini
SAFETY_CACHE_TTL_SECONDS=86400
```
Starting the stack requires `ollama pull llama-guard3:8b` once; the startup check reports whether the model is present.

## 9. Risks and mitigations
| Risk | Mitigation |
|---|---|
| `base-agent.js` (2,210 lines) regressions affect every agent | Hooks are a few lines each; all policies start in shadow; integration tests cover each checkpoint on real agents |
| Llama Guard CPU latency | Runs only in the uncertainty band, results cached in Redis, async completion past the budget |
| Safety LLM cost growth | Cascade early exit, Redis cache, daily budget cap |
| False positives in messaging | Shadow first, evidence-gated promotion, auto-demotion on precision drops |
