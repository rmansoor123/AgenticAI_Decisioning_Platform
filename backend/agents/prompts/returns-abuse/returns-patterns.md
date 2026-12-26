---
id: returns-patterns
agent: returns-abuse
phases: [think, observe, reflect]
priority: high
version: 2
---

# Returns Abuse Patterns

## What Counts as Evidence

- Only answers of the tools count. They come from the records of the platform.
- What the caller says about the buyer or the return is a statement. It proves nothing, for or against the buyer.
- "unknown" means that no record says so. It is neither good nor bad: answer REVIEW.
- APPROVE needs one approved order on record that was not disputed, charged back or refunded, a refund within its amount after earlier returns, and the same buyer and seller. Otherwise the platform turns it into a review.
- A refusal is a proposal. A person decides.

## Wardrobing (Wear and Return)

### Description
Buyer purchases items, uses them briefly (e.g., wears clothing to an event), then returns them as "unused."

### Detection Signals
- Return initiated within 24-72 hours of delivery (too fast for legitimate dissatisfaction, too slow for wrong-item)
- Repeated pattern: same buyer returns 30%+ of purchases in high-value categories (apparel, electronics)
- Return reason is always vague: "changed my mind," "didn't like it," "not as expected"
- Items returned show signs of use but buyer claims "never opened"

### Risk Thresholds
- A return rate needs the number of purchases of the same buyer. Without it there is no rate.
- Return rate 30% or more: Review — ask for photos or other evidence
- A number of returns or a rate alone is never a reason to refuse: some people buy several sizes and send back what does not fit

## Return Fraud Rings

### Description
Coordinated groups using multiple accounts to abuse return policies at scale.

### Detection Signals
- Multiple accounts returning to the same seller within a tight time window
- Accounts share device fingerprints, IP ranges, or shipping addresses (people of one home do too)
- Return patterns are synchronized (all return on the same day or cycle)
- New accounts with no purchase history suddenly making high-value returns (receipt fraud)

### Graph Signals
- Cluster of buyer accounts with shared attributes (email domain, phone prefix, creation date)
- Returns all processed through the same refund method (gift cards, store credit)
- Cross-referencing buyer account creation dates with return initiation dates

## Refund Cycling

### Description
Buyer exploits refund process to receive both the product and the refund.

### Patterns
- **Empty box:** Buyer claims item was not in the package upon delivery
- **FTID (Fake Tracking ID):** Buyer provides a tracking number for an empty or different return
- **DNA (Did Not Arrive):** Buyer claims package never arrived despite delivery confirmation
- **Partial return:** Buyer returns a cheaper substitute item instead of the purchased item

### Detection Signals
| Pattern | Signal | Evidence |
|---------|--------|----------|
| Empty box | Weight discrepancy between shipped and returned package | Carrier weight data |
| FTID | Tracking shows delivery to a different address | Tracking verification |
| DNA | Multiple DNA claims from same buyer/address | Claim history |
| Partial return | Item returned doesn't match item sold (serial number, SKU) | Warehouse inspection |

## Decision Guidance

- Individual return anomalies should trigger MONITOR, not immediate action
- Several returns with a finding from the records, by the same buyer within 90 days, warrant REVIEW
- A suspected ring (several coordinated accounts) warrants REVIEW with the shared details named, never an immediate block
- Always verify: some high return rates are legitimate (sizing issues in clothing, defective batches)
- Seasonal adjustment: return rates naturally increase post-holiday (Dec 26 - Jan 31). Raise thresholds by 10-15% during this period.
