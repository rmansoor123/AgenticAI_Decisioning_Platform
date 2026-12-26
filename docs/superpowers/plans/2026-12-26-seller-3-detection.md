# Plan: seller risk S3 — measured detection
Spec: `docs/superpowers/specs/2026-12-26-seller-3-detection-design.md` (binding).

## Global constraints
Postgres only through `db_ops`, every call awaited. Recorded only: no status, decision, score, policy or prompt changes. No raw value of a seller in an assessment, log or error. Country, nationality, language and kind of name are no evidence. ATO code and `payment-risk-agent.js` untouched; `seller-honest-v1/v2` and the reports of S1 and S2 unchanged. Subagents: no services, database, Docker, network, paid calls, `.env`, installs, push or merge; no agents of their own. **Seeds: development 5401-5406 only; tests under 100; never 5101-5106, 5201-5206, 5301-5306, 5071, not even to try the command.** No change of a guarded file to see whether a guard works; write a test with invented seeds instead.

| Task | Content | Files under `backend/` |
|---|---|---|
| 1 | Findings and priority, pure | `services/seller-risk/detection/{findings,priority}.js` |
| 2 | Measurement on simulated sellers, estimate of the points on 5401-5406, frozen file, sealed held-out command | `evaluation/seller-risk/detection/` |
| 3 | Recording, renewal, backfill, view | `services/seller-risk/detection/record.js`, `view.js` |
| 4 | Page | `src/components/seller-risk/` |
| 5 | Held-out run (controller, once), final review, docs, live check | |

In this order; each task has its own review. The outside verification (`feature/seller-verification`) is merged first or after; Task 3 has to work with and without it.

## Interfaces
- `findingsOf({ checks, links, duplicates }) -> [{ code, group }]`, sorted, no duplicates; throws nothing, unreadable parts are listed as `unread`
- `priorityOf(findings, points) -> { version, priority, sum, items: [{ code, points }], basedOn: { answered, of }, notes }`
