# Add bounded finiteNumber coercion helper to z.coerce

- **Repository:** `colinhacks/zod` (v4.3.6)
- **Base Commit:** `ca3c8629c0c2715571f70b44c2433cad3db7fe4e`
- **Target Module:** `packages/zod/src/v4/classic/coerce.ts`
- **Behavioral Axis:** Eligibility & Thresholds

## Problem Statement

Add a `finiteNumber(params?)` coercion helper to `packages/zod/src/v4/classic/coerce.ts` that coerces inputs to finite numbers and enforces optional inclusive `min` and `max` thresholds while preserving all existing coercion exports.

## Functional Requirements

- Export `ZodFiniteNumberParams` extending `core.$ZodNumberParams` with optional `min?: number` and `max?: number` properties.
- Export `finiteNumber<T = unknown>(params?: string | ZodFiniteNumberParams): ZodCoercedNumber<T>` from `packages/zod/src/v4/classic/coerce.ts`.
- The returned schema must coerce inputs using `core._coercedNumber(schemas.ZodNumber, params)` and reject non-finite values (`Infinity`, `-Infinity`, `NaN`) via `.finite()`.
- When `params` is an object with `min !== undefined`, the schema must enforce an inclusive lower bound (`>= params.min`) via `.min(params.min)`.
- When `params` is an object with `max !== undefined`, the schema must enforce an inclusive upper bound (`<= params.max`) via `.max(params.max)`.

## Edge Cases & Invariants

- A `min` or `max` threshold of `0` must be enforced rather than skipped by a truthiness check.
- Exact boundary values equal to `min` or `max` must be accepted.
- Infinite values (`Infinity`, `-Infinity`, `"Infinity"`) must be rejected even when no `min` or `max` is specified.

## Acceptance Criteria

- All existing tests in `packages/zod/src/v4/classic/tests/coerce.test.ts` pass without modification.
- All new feature tests for `finiteNumber` fail on the base source and pass on the reference implementation.

## Out of Scope

- Modifying `z.coerce.number()` behavior or existing non-numeric coercion helpers.
- Adding exclusive bound options or custom rounding modes.
