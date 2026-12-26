# Plan: seller verification by outside services
Spec: `docs/superpowers/specs/2026-12-26-seller-verification-design.md` (binding).

## Global constraints
Postgres only through `db_ops`, every call awaited. Off by default; with nothing configured no answer, event, status or decision changes. No raw value of a seller, key, token or link in table, log, event, answer or error. No real network call in any test: `fetch` is passed in. Test answers never confirm; simulated sellers are never sent. ATO code, `payment-risk-agent.js`, the present onboarding decision and `seller-honest-v1/v2` for old rows untouched. Subagents: no services, database, Docker, network, paid calls, `.env`, installs, push or merge; no agents of their own. No spent or reserved seeds. Tests first; plain short comments in the style of the neighbouring files.

| Task | Content | Files under `backend/` |
|---|---|---|
| 1 | Switches, HTTP helper, contract, Stripe and Plaid adapters, webhook signatures, name comparison | `services/seller-risk/verification/{config,http,contract,stripe-identity,plaid-bank,names}.js` |
| 2 | Migration 035, store, service: start, answer, refresh, limits, binding | `shared/common/migrations/035-*`, `init-postgres.sql`, `verification/{store,service}.js` |
| 3 | Renewed honest assessment with provider results, webhook route, command | `seller-risk/{assess,record}.js`, `verification/{ingress,cli}.js`, `gateway/body-limits.js`, `package.json` |
| 4 | Page section and view | `seller-risk/view.js`, `src/components/seller-risk/` |
| 5 | Final review, SQL check on a throwaway Postgres, docs (controller) | `CLAUDE.md` |

In this order; each task has its own review.

## Interfaces
- `verificationConfig(env) -> { identity: { status: 'on'|'off', reason, provider, live }, bank: {...}, dailyLimit }`; no key in it
- `createStripeIdentity({ secretKey, webhookSecret, fetch, now, timeoutMs })`, `createPlaidBank({ clientId, secret, environment, webhookUrl, fetch, now, timeoutMs })`, both with the contract of the spec; `contractTests(makeAdapter)` runs the same cases on both
- `samePersonName(stated, verified) -> true|false|null` (null: cannot be compared)
- An answer becomes a check result only through `checkResult` (`checks/result.js`), source `stripe-identity` or `plaid`
- Order of names, middle names and accents must not make an honest person a mismatch: a missing middle name is the same person; a different last name is `mismatch`; when in doubt `null`
