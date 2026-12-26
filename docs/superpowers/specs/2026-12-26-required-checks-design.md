# No approval without an identity and a bank check — design
Approved by the user on 2026-12-26 ("yes", to: always require the identity and bank checks before an approval).

**Why.** The language model plans the checks. In live run `S5071C_20261226` it left out `verify_identity` and `verify_bank_account` for sellers 42 and 49, its reflection turned REVIEW into APPROVE, and both became ACTIVE. POL-002 stops a check that ran and failed, not one that is missing.

**Goal.** Both checks are always planned, and an approval needs an answer from both. Same way as `screen_watchlist` (`onboarding-checks.js`: added to the plan, a factor, a hold that no later step can lift).

**What counts as not checked:** no call; a call that failed or gave no data; a denied or withheld call; an answer that is about another seller; `source` `pre-qualified` (the seller only stated it: `kycVerified`, `bankVerified`) or `simulation`. A call that worked makes up for one that did not. Weak real checks (`format-validation`, `aba-checksum`) count as checked: they are what is there without a provider.

**No details are not a check** (ruling of the coordinator after the first version). Without an account number no answer of `verify_bank_account` counts, and without a document number none of `verify_identity`, whatever the tool says. A routing number alone is not enough. A number is given only if it has a digit other than zero after spaces, signs and invisible characters are removed, and is no placeholder word with up to three digits behind it ("none", "N/A 1", "test123"). That is no validity check: "1234" or "test12345" is given. An account number that the seller typed masked ("****5678", "XXXX5678") is not complete and counts as not given. So does a document number with four X or more in a row ("XXXX5678"), which the format check would accept; one with fewer can be real ("XX1234567"), so a mask that short is not seen.

**Known wrong hold:** a valid number without a digit from 1 to 9 counts as not given. German passports and identity cards use letters and digits, so such a number can exist ("L0JKLMNPR"). The seller goes to a person, and the reason says "The document number is missing or was not accepted", because the number may be there.

It is judged before the safety hooks put references in the place of values. The factor carries `reason: 'not_given'`, and the hold says that the number is missing or was not accepted. The gap counts once: the 20 points of `..._NOT_CHECKED` stay, because the hold depends on that factor; the points for "not verified" (15) and "verified" (-10) of the same check are dropped, because nothing was verified. A finding of its own stays: another owner of the account, or the refusal of a provider that was asked by its own id.

**Statements do not replace the two checks** (same ruling). `kycVerified`, `bankVerified`, `_preQualified` and `idVerification` are never passed to these two tools, by a model, the rules or a second round, so the real check runs. The other tools get them as before. The honest assessment still lists them as stated, because it reads them from the seller; the names on a scanned document are still screened, and a scanned document number is still checked.

**Whose answer it is.** A masked value is compared in what it shows at its start and end; one that shows nothing is no answer. X hides a digit in a number only, never in a name. The bank tool shows the first four characters, so the call gets the account number without the blanks, signs and invisible characters before it; the seller's data are not changed. Accepted limit: in enforce mode a number of six or more groups ("- - 1 2 3 4 5 6") is still a reference at that point, so it keeps what stands before it and may be held. **While something is missing,** a reflection can only ask for REVIEW or REJECT; any other word ("APPROVED", "ACTIVE", an object) approves nothing and does not soften a rejection. **Test sellers** (`test-connections.js`) start as EVALUATING and become EVALUATION_FAILED when the run fails.

**What happens:** factors `IDENTITY_NOT_CHECKED` and `BANK_NOT_CHECKED` (MEDIUM, 20 points, like `WATCHLIST_NOT_SCREENED`), and REVIEW instead of APPROVE with the reason, also after reflection, a second round, or the rules without a model. REJECT stays REJECT.

**Not in here:** a bank check that ran and failed still only adds points (the user decides); no change of POL-001 to POL-005; other agents as before; sellers decided earlier are not looked at again.

**Approaches:** a new policy in the policy engine was rejected, because it applies to all agents and runs before late revisions; trusting a better prompt was rejected, because a prompt is no guarantee.
