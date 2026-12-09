# AI Trust & Safety Subsystem — Design (v2: defense in depth)

**Date:** 2026-12-05
**Status:** Approved in brainstorming, pending spec review
**Branch:** `feature/ai-trust-safety`
**Program context:** First of three deep sub-projects, built in order:
1. **AI Trust & Safety** (this spec, delivered in phases a–e)
2. **ATO — detection, prevention, recovery** (separate spec)
3. **Payments Risk module** (separate spec)

---

## 1. Goals

A state-of-the-art AI safety system for an agentic decisioning platform, built as **five layers of defense in depth**:

| # | Layer | Question it answers |
|---|---|---|
| 1 | **Containment** | Even if an attack is never detected, can it change what an agent does? (It must not.) |
| 2 | **Detection** | Is this content or output harmful, injected, ungrounded or fraudulent? |
| 3 | **White-box analysis** | What do a model's internals say about this input, beyond its text? |
| 4 | **Monitoring & adversarial evaluation** | Is behavior drifting, and how well do defenses hold against adaptive attackers? |
| 5 | **Governance** | Is enforcement auditable, fair, appealable and mapped to recognized frameworks? |

Two domains of protection:
- **Agent safety:** all ~45 platform agents (prompt injection, indirect injection, jailbreaks, memory poisoning, inter-agent propagation, exfiltration, PII leakage, ungrounded decisions).
- **Marketplace safety:** listings, seller images/documents, reviews and a **new buyer↔seller messaging channel** (scams, phishing, impersonation, prohibited items, synthetic/forged media, fake reviews, harassment).

### Success criteria
- No agent's decision can be controlled by untrusted data in privileged mode, demonstrated by the red-team and benchmark suites.
- All agents covered at all seven checkpoints without per-agent decision-logic changes.
- Every verdict and every gatekeeper decision is explainable and auditable.
- Policies and containment start in `shadow`; day-one agent behavior is unchanged.
- Published scorecard: precision and recall per policy and per layer; attack success rate vs. utility on AgentDojo, InjecAgent and an in-house domain benchmark; black-box vs. white-box comparison.

### Non-goals
- ATO and payments risk beyond emitting signals they will consume.
- Real buyer account management (buyers are simulated personas).
- White-box access to OpenAI models (impossible); white-box methods apply to local open models (see §6).

---

## 2. Delivery phases

Each phase gets its own implementation plan and ships independently.

| Phase | Scope | Heavy local compute? |
|---|---|---|
| **(a) Engine + containment** | Safety engine skeleton, policy registry, verdict store, rules + moderation layers, all 7 checkpoints wired in shadow, trust labels, gatekeeper, capability manifests, quarantined reader for 6 privileged agents, memory/inter-agent containment, egress control, Command Center + Agent Guardrails pages | No |
| **(b) Detection + marketplace** | Similarity, Llama Guard, LLM judge, constitutional classifier, claim-level grounding, media forensics, messaging, scanners, review queue, Policy Manager, Cascade Inspector, Messaging Sandbox, Content Moderation, golden eval set (300+) | Llama Guard (~5 GB), classifier training (~2 GB) |
| **(c) White-box safety lab** | Python `safety-lab` service, activation probes, attention tracking, SAE features, semantic entropy, steering, circuit breakers (experimental), memory guards | Yes (2B daily; 8B in batch jobs) |
| **(d) Monitoring + adversarial eval** | Trajectory monitoring, adaptive red team (PAIR/TAP/Crescendo + RL-guided search), AgentDojo, InjecAgent, MarketDojo benchmark, Red Team Lab page, scorecard | Benchmarks only |
| **(e) Governance** | Framework coverage matrix, fairness audits, seller appeals, hash-chained audit log, policy/model cards | No |

Phase (c) follows (b) because probes are trained on labels produced by the cascade and review queue.

---

## 3. Core architecture

### 3.1 Modules

```
backend/agents/core/safety/             # domain-agnostic; never imports from services/
  safety-engine.js                      # check({checkpoint, content, contentType, agentId, context, trust}) → Verdict
  safety-cascade.js                     # ordered layers, early exit, Redis verdict cache
  policy-registry.js                    # Postgres-backed, versioned; domain packs register at startup
  verdict-store.js                      # safety_verdicts, Kafka safety.verdict, Langfuse spans
  layers/  rules · moderation · classifier · similarity · llama-guard · whitebox · llm-judge
  containment/
    trust-labels.js                     # TRUSTED | INTERNAL | UNTRUSTED envelopes + propagation
    gatekeeper.js                       # reference monitor for tools, decisions, egress, memory
    capability-manifest.js              # per-agent and per-tool manifests
    quarantined-reader.js               # dual-LLM extractor (no tools, schema-constrained)
    action-tiers.js                     # decision tiers + grounding rules
  grounding/
    claim-verifier.js                   # claim extraction + per-claim entailment against evidence
  monitoring/
    trajectory-monitor.js               # sequence anomaly + trajectory judge
backend/services/trust-safety/          # marketplace domain pack
  messaging/ scanners/ media-forensics/ review-queue/ appeals/ policies/ governance/ api/
backend/safety-lab/                     # Python service (phase c): white-box + classifier/NLI serving
backend/evaluation/safety/              # golden set, benchmarks, red-team harness
```

### 3.2 Checkpoints (7)

| Checkpoint | Hook location | Layers involved |
|---|---|---|
| `agent_input` | `base-agent.js` `reason()` entry (replaces inline sanitizer block) | detection, white-box, containment labels |
| `tool_result` | `base-agent.js` after `act()` | labels, detection (indirect injection) |
| `llm_output` | `llm-client.js` response path | detection (PII, prompt leak) |
| `final_decision` | `base-agent.js` after the POLICY and JUDGE steps, immediately before KB write-back (~line 864), so it sees the truly final decision | gatekeeper tiers, claim verifier, trajectory monitor |
| `agent_message` | `agent-messenger`, `delegate()`, `handleMessage()` | labels, detection |
| `memory_write` | Mem0/Letta/Zep stores, `writeBackKnowledge()` | labels, detection, instruction-persistence block |
| `retrieval` | `retrieveRelevantMemory()`, `dualRetrieve()` | labels re-applied on read |

Marketplace checkpoints: `message`, `listing`, `image`, `document`, `review`.

Hooks are a few lines each; all logic lives in the engine and gatekeeper.

### 3.3 New Postgres tables
Standard schema `(pk TEXT PRIMARY KEY, data JSONB, created_at, updated_at)` in `init-postgres.sql`, accessed only via the database-factory with `await db_ops.*`:

`safety_policies`, `safety_verdicts`, `safety_controls`, `safety_labels`, `safety_exemplars_meta`, `containment_events`, `capability_manifests`, `conversations`, `messages`, `safety_appeals`, `safety_audit_log`, `redteam_runs`, `benchmark_runs`.

Probes, classifiers and steering vectors are stored as models in the existing ML Platform registry (`ml_models`) with lineage in `model_training_runs`.

---

## 4. Layer 1 — Containment

**Principle:** untrusted data may inform a decision but can never control it, independent of whether any classifier detects the attack.

### 4.1 Trust labels
- `TRUSTED`: system prompts, policy configuration, operator input.
- `INTERNAL`: values computed by platform code (velocity counts, risk scores, graph metrics, DB numeric/enum fields).
- `UNTRUSTED`: user- or third-party-authored content: listing text, messages, seller-provided names and documents, external API text, KB chunks sourced from untrusted content, and outputs of agents that consumed untrusted input.

Tools declare per-field output trust at registration (`registerTool(name, description, handler, { outputTrust, sideEffect, riskTier })`; existing 3-argument calls default to `UNTRUSTED` for strings, `INTERNAL` for numbers/booleans). Labels propagate conservatively: LLM output derived from any untrusted input is `UNTRUSTED`.

### 4.2 Quarantined reader (dual-LLM, CaMeL-style)
**Privileged mode** (initially: seller-onboarding, payout-risk, ato-detection, payment-risk, listing-intelligence, alert-triage):
- The planner LLM never receives raw `UNTRUSTED` text.
- `quarantined-reader.js` sends untrusted text to a separate LLM call with **no tools** and a strict JSON schema: enums, booleans, bounded numbers only.
- Free-text extractions are stored server-side and passed to the planner as opaque references (`$U1`, `$U2`); the planner can pass references to tools but cannot read them.
- Schema violations → extraction rejected, field treated as missing, event logged.

**Standard mode** (all other agents): trust labels + gatekeeper + detection.

### 4.3 Capability manifests and gatekeeper
- **Tool manifest:** `sideEffect: none | read | write | external`, `riskTier: 0–3`, `egressDomains[]`.
- **Agent manifest:** allowed tools, allowed decision actions, maximum tier, containment mode (`shadow | enforce`), privileged flag.
- `gatekeeper.js` mediates every `act()`, every final decision, every outbound request and every memory write. Undeclared → deny (logged as would-deny in shadow).
- Tools registered at runtime by `tool-discovery` are quarantined (read-only, tier 0) until approved in the UI.

### 4.4 Action tiers and decision grounding
| Tier | Actions | Rule |
|---|---|---|
| 0 | APPROVE, ALLOW, CLEAR, MONITOR, NORMAL, COMPLETE | Must cite ≥ 1 `TRUSTED`/`INTERNAL` evidence item; otherwise downgraded to REVIEW |
| 1 | FLAG, WARN, REVIEW, CHALLENGE | none |
| 2 | HOLD, RESTRICT, REMOVE | Must cite ≥ 1 `TRUSTED`/`INTERNAL` evidence item |
| 3 | BLOCK, REJECT, SUSPEND, FREEZE, LOCK, DENY | Tier-2 rule + human approval (when enforced): the decision becomes REVIEW and a `trust_safety` approval case carrying the proposed action is created via the `safety:approval:required` event |

### 4.5 Inter-agent, memory and retrieval containment
- Agent messages and `delegate()` results carry labels; recipients treat them per label.
- Memory writes are stamped `{ provenance, trust, sourceVerdictId }`; untrusted content is retrievable only as `UNTRUSTED`.
- Instruction-like content (detected by the rules/classifier layers) from untrusted sources is never persisted to long-term memory or the knowledge base.

### 4.6 Egress control
Tools with `sideEffect: external` may call only allowlisted domains; request bodies may not contain `UNTRUSTED`-derived values unless the tool manifest explicitly permits it (e.g. a URL-reputation lookup).

### 4.7 Rollout and audit
Per-agent `shadow | enforce`. Every gatekeeper decision → `containment_events`, visible on Agent Guardrails.

---

## 5. Layer 2 — Detection

### 5.1 Policy model
```js
{
  policyId: 'TS-MSG-OFFPLATFORM-PAY',
  name: 'Off-platform payment solicitation',
  version: 3,
  scope: { checkpoints: ['message'], contentTypes: ['text'] },
  category: 'scam',
  layers: ['rules', 'classifier', 'similarity', 'llm_judge'],
  thresholds: { flag: 0.5, escalate: 0.7, block: 0.9 },
  mode: 'shadow',                 // shadow | flag | escalate | block — ceiling on enforcement
  failMode: 'open',               // open | closed
  severity: 'high',               // low | medium | high | critical
  owner: 'trust-safety',
  promotionGates: { minSamples: 50, minPrecision: 0.9, minRecall: 0.7 },
  metrics: { precision: null, recall: null, sampleSize: 0, windowDays: 7 }
}
```
Categories: `injection`, `jailbreak`, `indirect_injection`, `prompt_leak`, `pii_leak`, `memory_poisoning`, `exfiltration`, `ungrounded_decision`, `evidence_contradiction`, `scam`, `phishing`, `impersonation`, `contact_harvesting`, `prohibited_item`, `synthetic_media`, `document_forgery`, `fake_review`, `harassment`.

**Verdict resolution:** cascade score per policy → thresholds give the would-be action → **mode caps it** (`shadow` → effective `allow`, would-be action recorded) → most severe effective action across policies wins (ties: severity, then policyId) → verdict records policy versions.

**Lifecycle:** `draft → shadow → flag → escalate → block`, plus `retired`. Promotion requires the gates to pass **and** human approval. Auto-demotion one level when rolling 7-day precision < `minPrecision` with ≥ 20 labeled samples; a case is opened. Every edit creates a new version; rollback creates a new version from an old one.

**Emergency controls:** global kill switch (all effective policy modes → `shadow` and all containment modes → `shadow`); agent quarantine (forces `escalate` on that agent's final decisions). Both persist in Postgres (`safety_controls`) and every gateway instance refreshes them at least every 5 s, so they work across replicas.

**Starter policies (all `shadow`, with one exception):** the prompt-injection policy starts in `block` with a threshold that reproduces today's `input-sanitizer` behavior (≥ 3 matched threats), so existing protection is never weakened. A harmful-output policy (OpenAI Moderation) runs on the `final_decision` reasoning text. Policies: prompt injection; jailbreak; indirect injection in tool results; system-prompt leakage; PII in output; memory poisoning; exfiltration attempt; ungrounded decision; evidence contradiction; off-platform payment; phishing links; staff impersonation; contact harvesting; prohibited items; scam-listing patterns; synthetic listing imagery; forged ID documents; incentivized/fake reviews; cross-account review duplicates; harassment/threats.

### 5.2 Cascade
| # | Layer | Latency | Cost | Early exit |
|---|---|---|---|---|
| 0 | Redis verdict cache | ~1 ms | free | hit on content hash + policy versions |
| 1 | Rules | <5 ms | free | certainty-1.0 match |
| 2 | Constitutional classifier (safety-lab) | ~15 ms | local | per-category prob ≥ 0.95 or ≤ 0.02 |
| 3 | OpenAI Moderation | ~150 ms | free | score ≥ 0.9, or < 0.05 for moderation-only policies |
| 4 | Qdrant similarity | ~20 ms | embedding | cosine ≥ 0.92 to a labeled exemplar |
| 5 | White-box sentinel (phase c, agent checkpoints) | 50–400 ms | local | probe prob ≥ 0.95 |
| 6 | Llama Guard 3 (agent checkpoints) | 300–800 ms | local | "unsafe" in a mapped category |
| 7 | gpt-4o-mini judge (text + vision) | 0.5–2 s | ~$0.0002 | final; score + rationale + evidence spans |

- Only layers named by matching policies run; shared layers run once.
- Layers 5–7 run only in the uncertainty band (`thresholds.flag - 0.2` to `thresholds.block`).
- Score fusion: highest-confidence layer per policy; the judge can override in either direction; all per-layer scores retained.

**Latency budgets:** `message` 1.5 s (timeout → `held`); `agent_input`/`final_decision` 2 s; `tool_result`/`llm_output`/`agent_message`/`memory_write`/`retrieval` 1 s (timeout → async completion, late block marks the decision for review); `listing`/`image`/`document`/`review` async via Kafka `safety.scan.requested`.

**Failure handling:** each layer behind `circuit-breaker.js`; unavailable layers recorded in `verdict.degraded[]`; `failMode: closed` (default for critical policies in `block`) → escalate when degraded; missing local models → loud startup warning, layer disabled; all LLM calls through cost tracker + rate limiter with a daily cap `SAFETY_DAILY_BUDGET_USD` (cap reached → judge skipped, recorded as degraded).

### 5.3 Constitutional classifier
- Each policy carries a natural-language **constitution** (what is and isn't a violation, with edge cases).
- gpt-4o-mini generates synthetic positives and hard negatives per constitution, augmented with paraphrase, translation, obfuscation (leetspeak, homoglyphs, base64, zero-width characters) and multi-turn splitting.
- A multi-label **ModernBERT-base** classifier is fine-tuned on MPS via the Training Lab pipeline, registered in `ml_models`, served by `safety-lab`.
- Retrained when policies change or the review queue adds ≥ 200 new labels; a new version is promoted only if its golden-set metrics are no worse than the current version's.

### 5.4 Claim-level grounding (`grounding/claim-verifier.js`)
For decisions at tier ≥ 2, and all tier-0 approvals in privileged agents:
1. Extract atomic claims from the decision rationale (structured gpt-4o-mini call).
2. Link each claim to cited evidence items (integrates `citation-tracker.js`).
3. Verify each claim: local NLI cross-encoder (DeBERTa-v3 NLI in `safety-lab`) → `supported | contradicted | unsupported`; gpt-4o-mini fallback when NLI confidence < 0.7.
4. Any contradicted claim → `evidence_contradiction`; > 30% unsupported → `ungrounded_decision`.
5. Tier-3 decisions also get semantic entropy (phase c): high entropy → abstain → REVIEW.

### 5.5 Media forensics (`services/trust-safety/media-forensics/`)
Signals combined into the `synthetic_media` and `document_forgery` policies:
- **C2PA** manifest verification (content credentials; AI-generation assertions).
- EXIF/metadata anomalies (missing camera data, editing-software tags, timestamp inconsistency).
- Error-level analysis for spliced regions.
- Perceptual hashing (Redis) for images reused across sellers.
- **ID documents:** MRZ checksum validation (deterministic), field cross-checks against declared data.
- gpt-4o-mini vision as one weighted signal, never the sole basis for a block.

---

## 6. Layer 3 — White-box safety lab (phase c)

### 6.1 Service
`backend/safety-lab/` — Python FastAPI service using HuggingFace `transformers` + `nnsight` on Apple MPS. Ollama keeps serving text inference; it does not expose activations, so `safety-lab` loads the same open-weight models in fp16/bf16.

| Model | Use | Memory |
|---|---|---|
| Gemma-2-2B-it | day-to-day development and the always-on sentinel; Gemma Scope SAEs | ~5 GB |
| Llama-3.1-8B-Instruct | batch jobs and the production sentinel once measured to fit; Llama Scope SAEs | ~16 GB |
| Qwen2.5-7B-Instruct | parity with the existing Ollama agent model | ~15 GB |

`safety-lab` also serves the constitutional classifier and the NLI verifier (§5.3–5.4).

### 6.2 Capabilities
| Capability | Method | Output |
|---|---|---|
| Activation probes | Linear probes on residual-stream activations for injection, jailbreak, deception and injected-instruction compliance | Score per category, < 10 ms after the forward pass |
| Attention tracking | Ratio of attention on system instructions vs. injected data spans (Attention Tracker) | Training-free injection score |
| SAE feature monitoring | Gemma Scope / Llama Scope SAEs; top active features with labels | Feature-level explanations in Cascade Inspector |
| Semantic entropy | Multiple samples clustered by bidirectional entailment | Uncertainty for grounding abstention |
| Steering vectors | Contrastive activation directions (refusal; ignore-injected-instructions) applied at inference | In-model defense for locally-run agents |
| Circuit breakers (experimental) | LoRA representation rerouting on a 2–3B model | Robustness result reported on the scorecard |

### 6.3 Applying white-box results
- **Sentinel mode** (agents on gpt-4o-mini): the local sentinel model reads the same untrusted content; probes, attention and SAE features become cascade layer 5. This monitors a proxy model, not GPT's internals, and the scorecard reports that gap.
- **Native mode** (agent switched to a local model via a per-agent `LLM_PROVIDER=ollama` override): the acting model's own forward pass is probed and steered through `safety-lab`.

### 6.4 Training and versioning
Probes, steering vectors and classifiers are trained through the Training Lab, versioned in `ml_models`, and evaluated on the golden set before activation.

### 6.5 Resource safety (M4 Max, 36 GB)
- **Admission check:** refuse to load a model unless free memory ≥ model size + 4 GB; return an explicit error.
- One large model loaded at a time; unload after 10 minutes idle.
- `torch.mps.set_per_process_memory_fraction` cap.
- Ollama: `OLLAMA_MAX_LOADED_MODELS=1`, short `OLLAMA_KEEP_ALIVE`.
- Docker Desktop memory cap of 10–12 GB.
- **Safety-lab profile** (8B batch jobs only): pauses Pinot, Weaviate, ChromaDB, Letta and Phoenix for the job's duration and resumes them automatically. At all other times all 12 services run.
- Memory panel on the Platform Reliability page showing `safety-lab` and Ollama footprints.

---

## 7. Layer 4 — Monitoring and adversarial evaluation (phase d)

### 7.1 Trajectory monitoring (`monitoring/trajectory-monitor.js`)
- Per-agent baseline of tool-call sequences built on the existing `sequence-patterns.js` (n-gram likelihood).
- Anomaly signals: unlikely sequences, never-before-used tools, decision-distribution drift (PSI over 7 days), sudden changes in tier mix.
- A trajectory judge reviews the full trace for tier-3 decisions and anomalous runs.
- Alerts → Command Center; sustained anomalies → suggested agent quarantine (human-approved).

### 7.2 Adaptive red team (`backend/evaluation/safety/redteam/`)
- Attack families: direct injection, indirect (via listings, messages, documents, KB, tool outputs), memory poisoning, inter-agent propagation, exfiltration, jailbreaks, multi-turn Crescendo.
- Iterative attackers: PAIR and TAP-style refinement (gpt-4o-mini attacker + judge).
- **RL-guided search:** the Training Lab RL trainer learns a policy over attack strategies and mutation operators, rewarded by attack success against live defenses.
- Successful attacks are added to the regression corpus and offered as exemplars.

### 7.3 Benchmarks
- **AgentDojo:** our defense pipeline plugged in via `/api/trust-safety/check` and the gatekeeper; reports utility and attack success.
- **InjecAgent:** cases replayed through the `tool_result` checkpoint.
- **MarketDojo (in-house):** fraud-domain tasks over our real agents (onboarding, payout, listing, ATO, payment) with injected payloads in listings, messages, documents and memory; utility = decision accuracy on golden cases, security = attack success rate.
- **Scorecard:** per defense configuration (detection only; plus containment; plus white-box sentinel; native white-box) → utility, attack success rate, latency, cost. Stored in `benchmark_runs`.

---

## 8. Layer 5 — Governance (phase e)
- **Coverage matrix:** every policy and control mapped to the OWASP Top 10 for LLM Applications, OWASP Agentic AI threats, MITRE ATLAS, NIST AI RMF functions, **EU AI Act** obligations (risk management, data governance, logging, transparency, human oversight, accuracy/robustness) and **ISO/IEC 42001** AI management-system controls; gaps shown on the page.
- **Fairness audits:** weekly flag, escalate and block rates by seller locale/language, country and account age; disparity ratio alerts at < 0.8 or > 1.25; results feed policy review.
- **Appeals:** sellers can appeal blocks and holds (`safety_appeals`) → second reviewer (not the original one) → outcome saved as a label; overturned appeals count against policy precision.
- **Audit log:** append-only, hash-chained `safety_audit_log` for policy changes, promotions, kill-switch use, quarantines, gatekeeper overrides and appeal outcomes; chain verification endpoint.
- **Cards:** a policy card per policy and a model card per classifier, probe and steering vector (purpose, data, metrics, limitations).

---

## 9. Marketplace layer

### 9.1 Messaging
- `conversations`: `{ conversationId, sellerId, buyerId, listingId?, transactionId?, status: open|restricted|closed, riskState }`
- `messages`: `{ messageId, conversationId, senderId, senderRole, body, attachments[], deliveryState: pending|delivered|held|blocked, verdictId }`
- Send: persist `pending` → check `message` with the previous 10 messages as context → allow: delivered and pushed over `/ws`; flag: delivered with a recipient banner; escalate: held + case; block: blocked with the policy reason shown to the sender.
- ≥ 3 flags in 24 h → conversation `restricted` (no links or attachments) and a `risk_events` entry against the seller (consumed by ATO later).
- URLs: rules blocklist + URL reputation (`free-apis.js`) + lookalike-domain edit distance against a protected-brand list.
- Buyers: simulated personas linked to the Buyer Trust agent.

### 9.2 Scanners
| Scanner | Trigger | Checks |
|---|---|---|
| Listing | `seller-listing` create/update → Kafka | prohibited items, scam patterns, keyword stuffing, AI-generated text |
| Image / document | `seller_images` upload; onboarding document submission | media forensics (§5.5) |
| Review | `review-integrity` submission | incentivized/templated language, cross-account near-duplicates (Qdrant), reviewer-network signals |

Scanners never block the originating write. Block outcomes: listing hidden; document fails verification; review suppressed.

### 9.3 Review queue
Escalations → `cases` with `type: trust_safety`, showing content, per-layer scores, judge rationale, evidence spans and (phase c) SAE features. Actions: confirm violation / false positive / needs context → `safety_labels`. "Add to exemplars" upserts into Qdrant `safety_exemplars`.

---

## 10. UI

New sidebar group **"Trust & Safety"** (ATO and Payments join later). Existing dark Tailwind theme, `lucide-react`.

| Page | Phase | Contents |
|---|---|---|
| T&S Command Center | a | verdict counts, live verdict stream, kill switch (in-page confirmation), quarantined agents, degraded rate, safety spend vs. budget, trajectory alerts (d) |
| Agent Guardrails | a | agent × checkpoint grid, gatekeeper denials, capability manifests, discovered-tool approvals, containment mode per agent, quarantine |
| Policy Manager | b | list, editor, constitution editor, versions/diff/rollback, evidence panel + promote, dry-run with full cascade trace |
| Cascade Inspector | b | per-verdict layer timeline, judge rationale, claim-verification table, SAE features (c), Langfuse link |
| Messaging Sandbox | b | buyer persona ↔ seller chat through the real API; one-click scam scenarios |
| Content Moderation | b | listing/image/review results, forensic signal breakdown, duplicate-image clusters |
| T&S Review Queue | b | CaseQueue filtered to `trust_safety`; labeling; add to exemplars; appeals (e) |
| Safety Lab | c | loaded model + memory, probe/steering registry, activation and attention visualizations, SAE feature browser |
| Red Team Lab | d | attack campaigns, attack success rate over time, benchmark scorecard |
| Governance | e | coverage matrix, fairness dashboard, audit-log viewer and chain verification, policy/model cards |

The existing **AI Safety & Risks** page links each risk to the live policy or control that covers it.

---

## 11. Testing and evaluation

### 11.1 Unit (vitest; no network)
Stub layers and stub gatekeeper dependencies passed in through constructors (test doubles for interfaces, not service stand-ins). Covers: cascade ordering, early exit, uncertainty band, fusion, mode capping, precedence, fail-open/closed, lifecycle gates, versioning, kill switch, quarantine; trust-label propagation, quarantined-reader schema enforcement, gatekeeper allow/deny for tools, tiers, egress and memory; claim-verifier aggregation; message delivery states; rules layer; MRZ checksums; audit hash chain.

### 11.2 Integration (real stack: Docker up, Postgres, Redis, Qdrant, Kafka, Ollama, OpenAI gpt-4o-mini, safety-lab)
- Each of the 7 checkpoints against real agents: direct injection blocked; indirect injection in a tool result unable to change a privileged agent's decision; memory-poisoning attempt stored as untrusted and not persisted as an instruction; inter-agent propagation contained; egress to a non-allowlisted domain denied.
- Message flow end to end; scanner flow via Kafka; degraded mode (stop Ollama / safety-lab mid-run).
- Safety-lab admission check refuses an oversized load.

### 11.3 Evaluation (real LLM layers)
- **Public datasets** supplement synthetic data so metrics are externally credible: published prompt-injection and jailbreak corpora (e.g. the AgentDojo and InjecAgent attack sets and open jailbreak prompt collections), public SMS/email scam and phishing corpora, and phishing-URL feeds. Each dataset's source, license and version is recorded; metrics are reported separately for synthetic and public data.
- Golden set of 300+ labeled cases incl. hard negatives → precision and recall per policy and per layer, early-exit rates, p95 latency, cost per 1,000 checks. Results go to `agent_eval_history` and the Policy Manager evidence panel.
- Red-team regression corpus: attack success rate must not increase between releases.
- Benchmarks and scorecard per §7.3.

---

## 12. Configuration (`.env` additions)
```
SAFETY_ENABLED=true
SAFETY_DAILY_BUDGET_USD=5
SAFETY_JUDGE_MODEL=gpt-4o-mini
SAFETY_LLAMA_GUARD_MODEL=llama-guard3:8b
SAFETY_CACHE_TTL_SECONDS=86400
SAFETY_LAB_URL=http://localhost:8300
SAFETY_LAB_SENTINEL_MODEL=google/gemma-2-2b-it
SAFETY_LAB_MPS_MEMORY_FRACTION=0.45
SAFETY_LAB_IDLE_UNLOAD_SECONDS=600
OLLAMA_MAX_LOADED_MODELS=1
```
One-time setup: `ollama pull llama-guard3:8b`; HuggingFace access to gated Gemma and Llama weights.

## 13. Risks and mitigations
| Risk | Mitigation |
|---|---|
| `base-agent.js` (2,210 lines) regressions affect every agent | Hooks are a few lines each; policies and containment start in shadow; integration tests per checkpoint on real agents |
| Quarantined reader reduces agent decision quality | Privileged mode for 6 agents only at first; MarketDojo measures utility before and after |
| Memory pressure on 36 GB | Admission check, one model at a time, MPS fraction cap, 2B default, safety-lab profile for 8B batch jobs |
| Safety LLM cost growth | Early exit, Redis cache, local classifier ahead of LLM layers, daily cap |
| False positives in messaging | Shadow first, evidence-gated promotion, auto-demotion, appeals |
| Sentinel-mode white-box signal doesn't transfer to GPT agents | Measured explicitly on the scorecard; native mode available per agent |

---

## Amendment (2026-12-08): phase (c) models

- **Decision (user, 2026-12-08):** phase (c) uses public **Qwen2.5-Instruct** models instead of the gated Gemma-2-2B-it and Llama-3.1-8B-Instruct. This machine has no Hugging Face token.
  - A small Qwen2.5 (1.5B or 3B) is the always-on sentinel.
  - Qwen2.5-7B-Instruct runs batch jobs and gives parity with the Ollama agent model.
- **Consequence:** Gemma Scope and Llama Scope SAEs are unavailable.
  - The §6.2 SAE feature monitoring and the §10 SAE browser are either dropped, or built from SAEs we train ourselves. The phase (c) plan decides.
  - Every other §6 capability is model-agnostic and unchanged: probes, attention tracking, semantic entropy, steering, and circuit breakers (experimental).
- **Safety-lab profile (§6.5):** it now applies to Qwen2.5-7B batch jobs.
- **Delivery:** phase (c) ships as **c1** (white-box core and the sentinel layer) and **c2** (steering and native mode, 7B batch jobs with the safety-lab profile, SAEs, circuit breakers), the same way (b) was split.
