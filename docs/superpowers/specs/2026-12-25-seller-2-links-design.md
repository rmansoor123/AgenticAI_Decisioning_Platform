# Seller risk S2: identity and links — design

Status: direction chosen by the user ("keep building 1-4", 2026-12-25). Builds on S1 (honest signals) and on the onboarding fixes (PR #6).

## Why
A banned seller who comes back with a new name is invisible today. S1 looks only at equal e-mail, phone, tax id and business name in the raw rows, at sign-up, one step deep. The graph service (`services/graph`) counts any connection and knows nothing of identity: a shared office looks like a ring. Bank accounts, documents and addresses are never compared.

## Goals
1. For each seller: which other sellers share which details, how strong that is, and what harmless reason there could be.
2. Notice a new seller who is linked to a blocked one.
3. Groups of linked sellers, explained link by link.
4. Measured on simulated sellers, with families, shared offices and accountants as lookalikes.

## Non-goals
No blocking, no score, no change of the onboarding decision (S4, only with the user's approval). No links by country, nationality or kind of name. No outside service. No face or device comparison (ATO keeps its own device data).

## Approaches
| | For | Against |
|---|---|---|
| **A. Fingerprint table in Postgres (chosen)** | exact, indexed, explainable; same pattern as Payments; no raw values | needs a migration |
| B. Neo4j / the present graph service | made for paths | a second store to keep in step; mixes harmless and telling links |
| C. Similarity by embeddings | finds near matches | cannot be explained; ties strangers together |

## Design
**Details and their strength** (`services/seller-risk/links/kinds.js`)

| Strength | Kinds | Harmless reason |
|---|---|---|
| strong | tax id, bank account (code + number), document number, register number | same owner with two shops |
| medium | e-mail, phone | family, accountant, agency |
| weak | address, website domain, internet address, business name | shared office, market place, provider |

Values are normalised (case, spaces, punctuation; phone digits; e-mail without `+tag`; public mail domains are no website). Placeholders and values under a minimum length give no fingerprint. The fixed values that the platform's own simulated scan makes up give none either; nothing in a request can switch a fingerprint off. A stated detail that cannot be read is reported by its kind.

**Fingerprints:** HMAC-SHA-256 with the key that Payments uses, under its own prefix `seller-link:v1:<kind>:`. Without the key the part is off and says so. No raw value in the table, logs, events or answers.

**Table** `seller_fingerprints` (migration 034): `(seller_id, kind, fingerprint, first_seen_at, last_seen_at, ended_at, simulated)`, key `(seller_id, kind, fingerprint)`, index `(kind, fingerprint, simulated)`. `ended_at` marks details that a seller has removed. Old fingerprints stay when a seller changes details: that is how a returning seller is noticed. Simulated and real sellers are never linked with each other.

**A link** is one other seller plus the shared kinds.
- strong link: one strong kind, or two different medium kinds
- possible link: one medium kind, or two different weak kinds
- one weak kind alone is no link
- **crowd rule:** a value shared by more than 10 sellers (weak kinds: 5) proves nothing; it is counted and shown as "shared by many", never as a link

**Groups:** connected over strong links only, at most 200 sellers and 3 steps; larger is reported as "too large to judge". Possible links are shown at the edge, never followed.

**Linked to a blocked seller:** status BLOCKED or the mark `blockedBefore`, over a strong link in one step that shares at least one strong kind = `linked_to_blocked`. A note only, `near_blocked`: a strong link of two medium kinds (relatives, accountants), a possible link, two strong links in a row, or a strong-kind value shared by a crowd with a blocked seller in it (so that junk sign-ups cannot hide a link). Who blocked and why stays with that seller and is not copied.

**When:** fingerprints when a sign-up starts; fingerprints and links after onboarding and after a profile change, beside the process, never waited for, time limit 5 s, errors logged without values. Stored as `data.linkAssessment` by one conditional statement, as in S1, and hidden from prompts and callers in the same way.

**Existing sellers:** `npm run seller:link-backfill -- --dry-run` counts, `--apply` writes; the controller runs it, only with the user's approval.

**Page:** the S1 section "Other sellers with the same details" becomes "Linked sellers": strength, shared kinds, harmless reason, status of the other seller, group. It says that a link is no proof.

**Honest decision:** gets the version `seller-honest-v2`: `linked_to_blocked` sends to a person. v1 stays for old rows. Still recorded only.

## Measurement
Simulator v2 adds: rings (3 to 8 sellers sharing a bank account or documents in turn), returning banned sellers who change most details, and families, shared offices, accountants, agencies and two-shop owners as lookalikes. Development seeds 5301–5306. S3 keeps 5201–5206.
Reported with intervals: returning banned sellers found, ring members found, honest sellers wrongly linked to a blocked one, honest sellers in a fraud group, the same for S1's rule. Targets, set now: at least 70 % of returning sellers who keep one strong detail; at most 1 % of honest sellers `linked_to_blocked`. A returning seller who changes everything cannot be found; the share of those is reported.

## Risks
- Guilt by association: hence one step, strong kinds only, wording, no automatic effect.
- The key: whoever holds it can test guesses; it stays in `.env`, and fingerprints never leave the server.
- Whoever deletes a seller has to delete its fingerprints (`deleteFingerprints`); no code deletes sellers today. Fingerprints of a seller who is gone are ignored and counted as `missing`.
