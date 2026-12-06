import { expect, test } from "vitest";
import * as coerce from "../coerce.js";

test("finiteNumber coerces finite values and rejects non-finite values", () => {
  const schema = coerce.finiteNumber();
  expect(schema.parse("42.5")).toEqual(42.5);
  expect(schema.parse(0)).toEqual(0);
  expect(() => schema.parse(Number.POSITIVE_INFINITY)).toThrow();
  expect(() => schema.parse(Number.NEGATIVE_INFINITY)).toThrow();
  expect(() => schema.parse("Infinity")).toThrow();
  expect(() => schema.parse(Number.NaN)).toThrow();
});

test("finiteNumber enforces inclusive min and max thresholds", () => {
  const schema = coerce.finiteNumber({ min: 10, max: 20 });
  expect(schema.parse("10")).toEqual(10);
  expect(schema.parse("15.5")).toEqual(15.5);
  expect(schema.parse("20")).toEqual(20);
  expect(() => schema.parse("9.99")).toThrow();
  expect(() => schema.parse("20.01")).toThrow();
});

test("finiteNumber enforces zero thresholds", () => {
  const nonNegative = coerce.finiteNumber({ min: 0 });
  expect(nonNegative.parse("0")).toEqual(0);
  expect(() => nonNegative.parse("-1")).toThrow();

  const nonPositive = coerce.finiteNumber({ max: 0 });
  expect(nonPositive.parse("0")).toEqual(0);
  expect(() => nonPositive.parse("1")).toThrow();
});
