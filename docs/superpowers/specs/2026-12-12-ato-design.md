# ATO — Detection, Prevention, Recovery — Design

**Date:** 2026-12-12
**Status:** Approved in brainstorming (sections 1–5), pending spec review
**Branches:** `feature/ato-1` … `feature/ato-4` (one per phase, each merged on the user's decision)
**Program context:** Second of three deep sub-projects:
1. AI Trust & Safety — `docs/superpowers/specs/2026-12-05-ai-trust-safety-design.md` (phases a–e, merged)
2. **ATO — detection, prevention, recovery** (this spec, phases ATO-1 … ATO-4)
3. Payments Risk module (separate spec; consumes this spec's "funds lost" signal)

---

## 1. Goals

Protect **seller accounts** against account takeover end to end:

| Stage | Question it answers |
|---|---|
| **Detection** | Is this login, session or sensitive action the real seller? Is a campaign hitting many accounts? |
| **Prevention** | What reversible friction (step-up, session revocation, payout hold) stops the attack before cash-out? |
| **Recovery** | How does an analyst return a taken-over account to its owner and undo the attacker's changes? |

The platform has no real seller login. ATO protects a **simulated, production-shaped identity layer**: real tables, a real Kafka stream, real services, fed by a seeded simulator of benign traffic and attack campaigns with ground-truth labels.

### Success criteria
- Every login and sensitive action is scored; the deterministic scorer's p95 is < 50 ms.
- The kill chain (access → persistence → cash-out setup → cash-out) is tracked per seller and stops the simulated attacks before cash-out in the benchmark, with the legitimate-friction rate reported alongside.
- The four actions are policies in the existing policy registry, start in `shadow`, and are promoted only by the user through the existing gates. Account lock and rollback are never automatic.
- An analyst can recover a taken-over account (freeze → re-verify → reset → roll back → release → unlock) with a second reviewer on unlock and bank rollback, every step in the phase e audit log.
- Sellers are notified of security events through real email delivered to a local Mailpit container, plus an in-app record.
- A trained model and campaign detection are measured on held-out campaigns, with an honest benchmark (detection by attack type, stage stopped, dollars held, friction, false lock recommendations).

### Non-goals
- Real authentication for the dashboard; buyer accounts; internal staff accounts.
- Real SMS, push or document verification (simulated).
- Automatic account locks or rollbacks.
- Payments-side loss handling beyond emitting the `funds_lost` signal.

---

## 2. Phases

| Phase | Delivers | Paid budget |
|---|---|---|
| **ATO-1 Identity & signals** | Migration 022 (identity tables, change journal, ground truth, IP reputation); simulator with personas and attack campaigns; Kafka `auth.events` ingestion; per-event deterministic scoring; ATO Overview (scores) and Seller Security Timeline; fixes to existing defects (§9) | $0 |
| **ATO-2 Prevention & kill chain** | `ATO_PACK` action policies (all `shadow`); action executor with mode semantics; simulated step-up MFA; kill-chain state machine; grey-zone agent hardening and `get_session_timeline`; audit hooks; ATO Overview actions and kill-chain funnel | ≤ $3 (controller-only, capped) |
| **ATO-3 Recovery** | Recovery cases and checklist; change-journal rollback; second reviewer; Mailpit (13th Docker service) + `seller_notifications`; `ato_lock` appeals target; Recovery Cases page | $0 |
| **ATO-4 Intelligence** | `ato-risk-v1` model (scikit-learn → ONNX → Triton), shadow-scored; campaign detection (Redis + Neo4j); isolated benchmark; fairness, coverage (MITRE ATT&CK, NIST SP 800-63B) and cards; Campaigns and Benchmark pages | ≤ $3 (controller-only, capped) |

Each phase gets its own implementation plan, task-by-task subagent build with reviews, a final whole-branch review, controller-run live verification with real numbers recorded in CLAUDE.md, and a merge decision by the user.

---

## 3. Architecture

ATO is a new domain module on the existing safety core (approach A):

```
simulator ──► Kafka auth.events ──► ingestion consumer ──► identity tables
                                         │
                                         ▼
                              deterministic scorer (<50 ms)
                                 │            │
                     grey zone (31–65)     kill-chain state machine
                                 ▼            │
                        ATO agent (async)     │
                                 └─────┬──────┘
                                       ▼
                         action executor ── ATO_PACK policies (mode)
                          │        │         │
                    step-up   revoke/hold   analyst case (lock, recovery)
                                       │
                         audit log (phase e) · notifications (Mailpit + in-app)
```

**Code layout**
- `backend/agents/core/account-security/` — domain-neutral primitives: session store, device store, step-up challenge, change journal, feature definitions, kill-chain engine. No seller-specific imports (keeps the core separable for other domains).
- `backend/services/ato/` — seller domain: simulator, ingestion, scorer wiring, action executor, recovery service, notifications, API.
- `backend/ml-training/ato/` — Python training (ATO-4).
- `backend/evaluation/ato/` — benchmark (ATO-4). The only code, with the trainer, allowed to read `ato_ground_truth`.
- `src/pages/ato/` and `src/components/ato/` — UI.

The existing `backend/services/business/seller-ato/` router stays mounted at `/api/ato` and gains the missing list endpoint; `POST /api/ato/evaluate` becomes a thin wrapper that writes an auth event and returns its current response shape (the ATO Live page and MarketDojo tasks keep working).

---

## 4. Identity data model (ATO-1, migration 022)

All tables follow the platform convention `(<pk> TEXT PRIMARY KEY, data JSONB NOT NULL, created_at, updated_at)` with expression indexes on queried fields; migration `022-ato-identity.js` + `.pg.sql`, idempotent, mirrored in `init-postgres.sql`; access through the database factory with awaited `db_ops`.

| Table | PK | Contents |
|---|---|---|
| `seller_identities` | `seller_id` | Synthetic email (`<id>@example.test`) and phone, MFA `{enabled, method: totp\|sms\|push, enrolledAt}`, `passwordChangedAt`, `state: ACTIVE\|STEP_UP_PENDING\|LOCKED\|RECOVERING`, `lockReason`, `watchUntil` |
| `auth_devices` | `device_id` (sha256 of sellerId + fingerprint) | sellerId, firstSeen, lastSeen, loginCount, challengeCount, blockCount, trust state |
| `auth_sessions` | `session_id` | sellerId, deviceId, ip, asn, networkType, geo `{country, city, lat, lon}`, createdAt, lastSeenAt, `status: ACTIVE\|REVOKED\|EXPIRED`, riskScore, stepUpSatisfied |
| `auth_events` | `event_id` | type (below), sellerId, sessionId, deviceId, ip, geo, userAgent, outcome, ts, `simulated: true`, `runId`. Indexes: (sellerId, ts), (ip, ts), (deviceId, ts), (type, ts) |
| `account_change_journal` | `entry_id` | sellerId, field `email\|phone\|mfa\|bank`, before, after, sessionId, actor `seller\|analyst\|system`, sourceEventId, `compensates` (entry id, for rollbacks). Append-only: no update/delete code path. Bank values stored as `{token, last4}`; APIs return masked values only |
| `ip_reputation` | `ip` | asn, networkType `residential\|mobile\|hosting\|vpn\|tor`, abuseScore 0–100, source `simulated` |
| `ato_ground_truth` | `label_id` | runId, campaignId, attackType, sellerId, attacker sessionIds and eventIds, stages reached |

Auth event types: `LOGIN_SUCCESS`, `LOGIN_FAILED`, `MFA_CHALLENGE_ISSUED`, `MFA_CHALLENGE_PASSED`, `MFA_CHALLENGE_FAILED`, `PASSWORD_RESET_REQUESTED`, `PASSWORD_RESET_COMPLETED`, `EMAIL_CHANGED`, `PHONE_CHANGED`, `MFA_RESET`, `BANK_CHANGED`, `PAYOUT_REQUESTED`, `SESSION_REVOKED`, `SESSION_EXPIRED`.

**Label wall:** only `backend/ml-training/ato/` and `backend/evaluation/ato/` may read `ato_ground_truth`. A unit test fails if any module under `backend/agents/` or `backend/services/ato/` (other than the simulator, which writes it) imports the ground-truth reader.

---

## 5. Simulator (ATO-1)

`backend/services/ato/simulator/` — seeded and reproducible (`--seed`), no LLM calls.

- **Personas** per seller: home city, 1–3 devices, usual login hours, travel probability, VPN habit, MFA method. Personas are simulator-private; detection learns baselines from history.
- **Benign traffic** including false-positive bait: real travel, new phone, forgotten password and reset, habitual VPN use, shared office IP.
- **Attack campaigns** (each with a campaignId and ground truth):
  - *Credential stuffing* — many accounts from hosting/VPN networks, high failure rate, a few successes.
  - *Targeted phishing* — correct password from a new device, then the kill chain.
  - *SIM swap* — phone change → SMS MFA reset → login → kill chain.
  - *Session hijack* — stolen session reused from a new IP/user agent mid-session.
  - *MFA fatigue* — repeated push challenges until approval.
- **Flow:** events → Kafka `auth.events` (key = sellerId) → ingestion consumer → tables; labels → `ato_ground_truth`. Every row carries `runId`.
- **Running:** controller CLI (`npm run ato:simulate -- --seed N --minutes M --campaigns ...`) and an optional low-rate scheduler, off by default (`ATO_SIMULATOR_SCHEDULE=false`).
- **Cleanup:** `--cleanup <runId>` removes a run's rows (used by integration tests).
- Step-up outcomes (ATO-2) are decided by the simulator per actor: legitimate sellers pass ~98%; SIM-swap attackers pass SMS; phishers fail TOTP ~90%; MFA-fatigue victims approve push after N prompts.

---

## 6. Detection (ATO-1 scoring; ATO-2 kill chain and agent)

**Features** (single definition file `account-security/features.json`, consumed by the Node scorer and the Python trainer; parity test):
device novelty and trust; travel speed km/h (haversine from the previous session); networkType and abuseScore; login-hour deviation from the seller's learned baseline; failure velocity per seller, IP and device (15 min / 1 h / 24 h); MFA method; sensitive changes in the last 72 h; messaging `risk_events` (`CONVERSATION_RESTRICTED`) in the last 7 days; active-campaign infrastructure membership (ATO-4).

**Score** 0–100 = versioned weighted sum (weights in config, version recorded on every score). Bands via the existing ThresholdManager: < 31 low; 31–65 grey → ATO agent asynchronously (existing budget and rate limiter); ≥ 66 or any critical factor → high. ATO-4 blends the model score only when `TS-ATO-MODEL` is promoted above `shadow`.

**Kill chain** (per seller, 7-day window): `ACCESS` (risky login) → `PERSISTENCE` (email/phone/MFA change or new MFA device) → `CASHOUT_SETUP` (bank change) → `CASHOUT` (payout request). Score rises with stage and time compression; bank change → payout within 72 h is an explicit weighted transition; a messaging restriction is a precursor signal.

**ATO agent** (grey zone only): stays privileged with its capability manifest; existing tools read the new tables; new tool `get_session_timeline`; `userAgent` and `deviceFingerprint` remain excluded / quarantined untrusted text.

---

## 7. Prevention (ATO-2)

`ATO_PACK` registered in the policy registry, every policy `mode: 'shadow'` at creation:

| Policy | Action | Automatic at `block`? |
|---|---|---|
| `TS-ATO-STEP-UP` | Require MFA for the session or sensitive action | Yes |
| `TS-ATO-REVOKE-SESSION` | Revoke the risky session | Yes |
| `TS-ATO-PAYOUT-HOLD` | Hold pending payouts; auto-expires after 72 h unless a case extends it | Yes |
| `TS-ATO-LOCK` | Lock the account | **Never** — `block` opens a priority analyst case |
| `TS-ATO-MODEL` (ATO-4) | Blend the model score into decisions | n/a (scoring layer) |

**Mode semantics:** `shadow` records the would-have action; `flag` records and alerts; `escalate` opens an analyst case with the recommended action; `block` applies the action (step-up, revoke, hold only). The executor enforces the lock rule regardless of mode; a unit test covers `TS-ATO-LOCK` at `block`.

**Promotion evidence** comes from analyst case outcomes through the existing label store and promotion gates. Simulator ground truth is displayed as "oracle precision" and never feeds the gates. The controller never changes modes; promotions are the user's.

Every applied action and every mode change is written to the phase e audit log (`notifyAudit`, never awaited, failure-isolated).

---

## 8. Recovery and notifications (ATO-3)

**Recovery case** (existing case queue `OPEN → IN_REVIEW → RESOLVED`, type `ATO_RECOVERY`) with a server-enforced checklist; each step is a guarded state transition and an audit entry:
1. **Freeze** — state `RECOVERING`; revoke all sessions; hold payouts; block sensitive changes.
2. **Re-verify identity** — simulated document/KYC check (simulator decides; attacker-initiated recovery fails).
3. **Reset** — password and MFA reset; enrolled devices reset except those confirmed in re-verification.
4. **Roll back** — journal entries in the suspect window grouped by session; the analyst selects entries; each undo appends a compensating entry (`compensates`). A bank change with a settled payout cannot be rolled back: the case records `funds_lost` (emitted as a `risk_events` entry, domain `ato`, for Payments Risk).
5. **Release** held payouts to the restored bank account.
6. **Unlock** — state `ACTIVE`, `watchUntil = now + 14 days` (boosted scoring, step-up on sensitive changes).

Lock, rollback and unlock are analyst-only. **Unlock and bank rollback require a second reviewer** distinct from the case's first reviewer, enforced server-side with the phase e per-reviewer tokens. Sellers appeal ATO locks through phase e appeals (new target type `ato_lock`).

**Notifications:** Mailpit added to `docker-compose.yml` (SMTP 1025, UI 8025, both bound to 127.0.0.1); `nodemailer` added as a dependency; `seller_notifications` table records every message and its delivery status. Events: new-device sign-in; email/phone/MFA/bank changed (also sent to the **previous** contact); step-up issued; account locked; each recovery step; recovery complete. Sends go through a retry queue with a visible failure counter and never block the security action. Templates contain no secrets and no account-acting links ("review in your dashboard"); recipients are `@example.test` only.

---

## 9. Existing defects fixed in ATO-1

1. The ATO agent reads `changes.bankAccount/email/password` and `createdAt` from `profile_updates`; rows carry `updateType`/`fieldChanged` → critical-change detection is empty. Fix to read the real fields.
2. The PayoutRisk agent filters `profile_updates` on `u.type`; rows carry `updateType` → bank-change timing never matches. Fix.
3. `src/pages/ATO.jsx` calls a list endpoint the router lacks → add `GET /api/ato` (paginated) and point the page at it.
4. ATO weight is `0.14` in `risk-profile/index.js` and `0.12` in `emit-event.js` → one exported constant (0.14, as documented) imported by both.
5. `performATOEvaluation` in the seller-ato router is dead code → remove.

---

## 10. Intelligence (ATO-4)

**Model:** scikit-learn `HistGradientBoostingClassifier` on the shared features; labels from `ato_ground_truth`; split by seller and time with whole campaigns held out; logged to MLflow; exported with `skl2onnx` (new Python dependency) to `backend/ml-training/model-repository/ato-risk-v1`; served by Triton. Shadow-scored (logged beside the deterministic score) until `TS-ATO-MODEL` is promoted. Model card generated through the phase e cards. Drift: PSI per feature and score-distribution shift. Triton unavailable → model step fails open (deterministic score decides).

**Campaign detection:** Redis counters per IP, ASN and device fingerprint across accounts (real time); Neo4j graph of seller–device–IP–bank-account every few minutes, clustering takeovers that share infrastructure (notably one payout bank account). Results in `ato_campaigns` (members, infrastructure, status). Membership of an active campaign's infrastructure raises other accounts' scores (proactive step-up). Neo4j unavailable → campaign detection fails soft.

**Benchmark:** a fresh seeded episode in an isolated namespace (never live tables), scored in-process with a frozen configuration. Metrics: detection rate per attack type, kill-chain stage reached before first action, payout dollars held, legitimate friction (step-ups per 1,000 benign logins), false lock recommendations, time to detect. Configurations: rules; rules + model; rules + agent; all. Agent configurations are paid and controller-only under a `--max-usd` cap; the default run is $0.

**Governance:** phase e fairness adds ATO step-up and lock rates by country, language and account-age band (same bucketing and minimum-cell rules); coverage adds MITRE ATT&CK and NIST SP 800-63B, every identifier verified or marked `unverified`; ATO policy cards come from the pack.

---

## 11. UI

Sidebar group **"Account Security"** (dark Tailwind, lucide-react):

| Page | Shows | Phase |
|---|---|---|
| ATO Overview (`/ato`, replaces current) | Score distribution, actions by mode (would-have vs applied), kill-chain funnel, active campaigns, simulator status | ATO-1 (scores) / ATO-2 (actions, funnel) |
| Seller Security Timeline (`/ato/sellers/:id`) | Sessions, devices, events, journal, score history | ATO-1 |
| Recovery Cases (`/ato/recovery`) | Queue, checklist, rollback picker, second-reviewer gate, notification log | ATO-3 |
| Campaigns (`/ato/campaigns`) | Campaign list and shared-infrastructure graph | ATO-4 |
| ATO Benchmark (`/ato/benchmark`) | Configuration comparison | ATO-4 |

`/ato/live` stays. Admin-only data (including WebSocket events) behind the admin token; seller-provided text rendered as React children only; email and phone masked in every list view.

---

## 12. Testing and rollout

- **Unit (offline, stubs):** feature maths including haversine; score versioning; kill-chain transitions; mode semantics including lock-never-automatic; journal append-only and compensating rollbacks; recovery state-machine guards and second reviewer; feature parity Node ↔ Python; label wall; notification retry and failure isolation.
- **Integration per phase (production stack):** Postgres, Kafka, Redis, Neo4j, Triton, Mailpit, real LLM for the grey-zone path. Each asserts no policy, containment or control change; no live-table row-count change for benchmarks; simulator runs cleaned up by `runId`.
- **Live verification per phase** by the controller; real numbers recorded in CLAUDE.md.
- **Rollout:** simulator scheduler off by default; every ATO policy starts in `shadow`; only the user promotes.

---

## 13. Global constraints (all phases)

- Production stack only (Postgres via the database factory, awaited `db_ops`; Kafka; Redis); never SQLite, in-memory or `USE_LLM=false`; respect `.env`.
- Real LLM calls; paid runs controller-only with hard `--max-usd` caps; subagents never run paid, Docker, migration, gateway or real-model commands.
- No policy, containment or control mode changes by any task or by the controller; no `/mode`, `/rollback`, `PATCH`/`POST /policies` or `POST /auto-demotion/run`.
- `backend/agents/core/account-security/` never imports seller-domain, `services/` or `evaluation/` code; `agents/core/safety/` never imports `services/` or `evaluation/`.
- Secrets and tokens never printed; `.env` checked with `grep -q` only.
- ES modules; node and the gateway run from the repo root.
- No Docker stop/pause beyond the approved safety-lab exception; adding the Mailpit service is approved by this spec.
- Ground truth never visible to detection code (label wall).
- Commits end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`; merges and pushes only on the user's explicit choice.

---

## 14. Decisions made in brainstorming

1. Identity source: simulated production-shaped auth layer (not real login, not API-only).
2. Accounts: sellers only.
3. Autonomy: graduated, shadow-first; step-up, revoke and payout hold may become automatic; lock and rollback are analyst-only.
4. Detection: per-event scoring, trained model, campaign detection and post-login kill chain — all in scope.
5. Recovery: full analyst recovery with journal rollback; notifications via local Mailpit plus an in-app store.
6. Architecture: new domain module on the safety core (approach A), four phases.
7. Promotion evidence: analyst outcomes, not simulator ground truth.
8. Canonical ATO risk-profile weight: 0.14.
