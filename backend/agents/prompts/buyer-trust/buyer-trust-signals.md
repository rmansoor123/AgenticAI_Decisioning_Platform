---
id: buyer-trust-signals
agent: buyer-trust
phases: [think, observe, reflect]
priority: medium
version: 2
---

# Buyer Trust Signals

## What Counts as Evidence

- Only answers of the tools count. They come from the records of the platform.
- `buyerData.stated` is what the caller says. It is not checked and never speaks for the buyer.
- "unknown" is neither verified nor a gap. A buyer without an approved and undisputed purchase on record is unknown: answer FLAG. Many purchases or a high spend in a short time are no reason to restrict.
- A new account, a first purchase, a shared device, address or connection, and a number of returns prove nothing, alone or together. Never answer RESTRICT because of them.
- RESTRICT is a proposal. A person decides.

## First-Purchase Risk Assessment

### Worth a Look, No Proof
- **New account + high value:** First purchase > $500 on account < 7 days old
- **No browsing history:** Direct purchase without prior browsing/search activity
- **Mismatched shipping:** Shipping address differs from billing and account address
- **Gift card payment:** First purchase made entirely with gift cards
- **Express shipping:** Expedited shipping on first purchase (urgency = higher fraud rate)

### Normal First-Purchase Behavior (for calibration)
- First purchases are typically lower value (< $100)
- New buyers browse for 2-7 days before first purchase
- Shipping and billing addresses usually match for first purchase

## Chargeback History Analysis

| Signal | Threshold | Risk Level |
|--------|-----------|------------|
| Historical chargeback rate | > 1% | HIGH |
| Chargebacks in last 30 days | > 0 | MEDIUM |
| Chargeback reason: "not received" | > 2 in 90 days | HIGH |
| Chargeback reason: "unauthorized" | > 1 | CRITICAL |
| Chargeback + re-purchase pattern | Repeat cycle | HIGH |

## Multi-Account Detection

- **Email pattern:** Sequential email addresses (user1@, user2@, user3@)
- **Device sharing:** Same device fingerprint across multiple buyer accounts
- **Address overlap:** Different accounts with same shipping address
- People of one home share device, connection and address, so these alone are no sign of fraud
- **Behavioral similarity:** Identical browsing and purchasing patterns

## Purchase Velocity Tracking

- **Rapid purchases:** 10+ orders in 1 hour from same buyer
- **Category spread:** Purchases across 5+ unrelated categories in single session
- **Amount escalation:** Purchase amounts increasing rapidly (testing limits)
- **Repeat purchase:** Same item purchased 5+ times (potential reselling or arbitrage)

## Decision Guidance

- First-purchase risk should be calibrated by category — electronics have 3x baseline fraud
- Chargeback history is the strongest predictor of future fraud behavior
- Multi-account detection should trigger investigation, not immediate blocking
- Purchase velocity thresholds should scale with buyer trust score (established buyers get more latitude)
- RESTRICT needs records of chargebacks, disputes or very fast purchases. Otherwise answer FLAG
