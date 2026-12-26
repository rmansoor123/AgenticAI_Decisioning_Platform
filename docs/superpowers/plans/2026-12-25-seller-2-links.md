# Plan: seller risk S2 — identity and links
Spec: `docs/superpowers/specs/2026-12-25-seller-2-links-design.md` (binding).

## Global constraints
Postgres only through `db_ops`, every call awaited. Record only: no decision, status, score, policy or prompt changes. No raw value in table, log, event, answer or error. Country, nationality and kind of name are no evidence. ATO code and `payment-risk-agent.js` untouched. Subagents: no services, database, Docker, network, paid calls, `.env`, installs, push or merge. Seeds: development 5301–5306 (controller only, once), tests under 100; never 5101–5106, 5201–5206, 5071.

| Task | Content | Files |
|---|---|---|
| 1 | Kinds, normalising, fingerprints | `services/seller-risk/links/{kinds,fingerprint}.js` |
| 2 | Migration 034, store: write, lookup, crowd count, delete | `shared/common/migrations/034-*`, `init-postgres.sql`, `links/store.js` |
| 3 | Link rules, groups, linked to blocked: pure functions | `links/{rules,groups}.js` |
| 4 | Recording after onboarding and profile change, backfill CLI, honest decision v2 | `links/{assess,record,backfill-cli}.js`, `decision.js` |
| 5 | Simulator v2 and measurement | `simulator/`, `evaluation/seller-risk/links/` |
| 6 | Page section | `src/components/seller-risk/LinkedSellers.jsx`, view |
| 7 | Final review, migration, live run (user's approval), docs | |

Tasks 1 and 3 may run in parallel (3 works on plain objects), then 2, then 4; 5 beside 4; 6 last. Each task: tests first, own review.

## Interfaces
- `fingerprintsOf(seller, { key }) -> [{ kind, fingerprint }]`, sorted, no duplicates; `null` without a usable key (the caller reports "off"), `[]` only when nothing is comparable
- As built, Tasks 2 and 3 changed the details below; `rules.js`, `groups.js` and `store.js` are the reference (`simulated` is required, links carry `reasons`, `blockedLinkOf({ links, crowds, group })`)
- `linksOf({ sellerId, own, others, counts }) -> { links: [{ sellerId, strength: 'strong'|'possible', kinds, blocked }], crowds: [{ kind, count }] }`
- `groupOf({ sellerId, neighbours }) -> { members, steps, tooLarge }`, `neighbours(ids) -> strong links` (async)
- `assessLinks(...) -> { version: 'seller-links-v1', at, status: 'done'|'unavailable', links, crowds, group, blocked: 'linked_to_blocked'|'near_blocked'|null, simulated }`
