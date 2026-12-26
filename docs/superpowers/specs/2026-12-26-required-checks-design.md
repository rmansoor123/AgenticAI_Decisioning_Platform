# No approval without an identity and a bank check — design
Approved by the user on 2026-12-26 ("yes", to: always require the identity and bank checks before an approval).

**Why.** The language model plans the checks. In live run `S5071C_20261226` it left out `verify_identity` and `verify_bank_account` for sellers 42 and 49, its reflection turned REVIEW into APPROVE, and both became ACTIVE. POL-002 stops a check that ran and failed, not one that is missing.

**Goal.** Both checks are always planned, and an approval needs an answer from both. Same way as `screen_watchlist` (`onboarding-checks.js`: added to the plan, a factor, a hold that no later step can lift).

**What counts as not checked:** no call; a call that failed or gave no data; a denied or withheld call; an answer that is about another seller; `source` `pre-qualified` (the seller only stated it: `kycVerified`, `bankVerified`) or `simulation`. A call that worked makes up for one that did not. Weak real checks (`format-validation`, `aba-checksum`) count as checked: they are what is there without a provider.

**What happens:** factors `IDENTITY_NOT_CHECKED` and `BANK_NOT_CHECKED` (MEDIUM, 20 points, like `WATCHLIST_NOT_SCREENED`), and REVIEW instead of APPROVE with the reason, also after reflection, a second round, or the rules without a model. REJECT stays REJECT.

**Not in here:** a bank check that ran and failed still only adds points (the user decides); no change of POL-001 to POL-005; other agents as before; sellers decided earlier are not looked at again.

**Approaches:** a new policy in the policy engine was rejected, because it applies to all agents and runs before late revisions; trusting a better prompt was rejected, because a prompt is no guarantee.
