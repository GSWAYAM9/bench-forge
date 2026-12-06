# Discount Codes with Eligibility Rules & Spend Thresholds

- **Repository:** `cart-core` (v1.4.2)
- **Base Commit:** `a8f3d21`
- **Target Module:** `src/cart.ts`
- **Behavioral Axis:** Eligibility & Thresholds

## Problem Statement

Extend ShoppingCart to register and apply promotional discount codes with category eligibility filters, minimum eligible spend thresholds, percentage/fixed discounts, and non-stackable replacement semantics.

## Functional Requirements

- Add registerPromoCode(promo: PromoCode) storing case-insensitive normalized codes (trimmed, uppercased) supporting kind: "percent" (1..100) or "fixed" (positive integer cents).
- Support optional eligibleCategories (allowlist), excludedCategories (denylist), minEligibleSubtotalCents threshold, and maxDiscountCents cap.
- Add applyPromoCode(code: string) returning { applied: boolean; reason?: string; discountCents: number }. Only one promo code may be active at a time; successfully applying a new code replaces any prior active code, while a rejected code must leave the previously active code intact.
- Compute discountCents in getSummary() dynamically against current eligible items so subsequent addItem/updateQuantity/removeItem calls re-evaluate threshold eligibility automatically.
- Tax must be calculated on post-discount subtotal (subtotalCents - discountCents), and discountCents must never exceed eligible subtotal.

## Edge Cases & Invariants

- If eligible items drop below minEligibleSubtotalCents after quantity removal, discountCents reverts to 0 without crashing.
- Fixed discounts exceeding the eligible item subtotal must clamp to the eligible subtotal rather than reducing ineligible items or creating negative totals.
- Whitespace and lowercase promo codes (e.g. " save20 ") must match registered codes.

## Acceptance Criteria

- Existing cart pricing, tax, and quantity behaviors pass all regression tests unchanged.
- Percentage discounts round to nearest cent via Math.round and obey maxDiscountCents.
- Rejected promo applications return descriptive reasons without clearing an already active valid code.

## Out of Scope

- Multi-code stacking or coupon expiration clocks
- Persistent coupon redemption limits across carts
