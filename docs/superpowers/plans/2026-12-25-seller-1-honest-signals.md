# Seller risk S1 plan: honest signals

Spec: `docs/superpowers/specs/2026-12-25-seller-1-honest-signals-design.md` (binding).

## Global constraints
- Nothing in S1 changes a seller's status, a decision that takes effect, a policy, a mode or a risk event. The present result stays as it is.
- Production stack only; every db_ops call awaited; database-factory pattern. New modules take their stores and clock as arguments.
- No paid or network call in tests. No secret, full document, bank or tax number in results, logs or UI (last 4 characters at most).
- Country, name, language and nationality are never evidence of fraud.
- Seeds: development 5101-5106, held-out 5201-5206 (S3 only, never run in S1), live 5071.
- Test first; commits end with the usual trailer; subagents never push, merge, or start services.

### Task 1: check results and the adapter
`backend/services/seller-risk/checks/{result,from-tool-result}.js` with tests. Every source the present tools can return is mapped (list them from the code); a property test over all sources and outcomes shows that nothing random, hashed, claimed or format-only can be "confirmed". Nothing is wired in yet.
### Task 2: honest decision
`decision.js`, pure, versioned, with an exhaustive table test over the required checks.
### Task 3: record beside the present decision
Store `honestAssessment` in the onboarding flow, best effort: a failure here never changes or delays the present result. Claims from the request body are recorded as claims. Tests show the present decision is unchanged, byte for byte, on fixtures.
### Task 4: seller simulator and simulated provider
Pure seeded plan, truth store, provider refused for sellers outside a marked run. Tests for spread over countries and for lookalikes per fraud kind.
### Task 5: baseline
Report of both decisions on seeds 5101-5106: fraud approved, honest sellers sent to a person, share of decisions that rested on invented results. Written once per version.
### Task 6: view
Seller page: checks with outcome, basis, reason; both decisions side by side.
### Task 7: review, live run on seed 5071, documentation
Asked first: live run, push, merge, and whether the honest decision takes effect.
