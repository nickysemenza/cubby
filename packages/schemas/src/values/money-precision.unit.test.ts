import { describe, expect, it } from "vite-plus/test";
import {
  sourceMajorToMinor,
  sourceMinorToMajor,
  wholeCentToMinor,
} from "./money";

describe("major-to-minor precision", () => {
  it.each([
    [1_000_000_003, "EUR"],
    [-1_000_000_003, "EUR"],
    [1_073_741_792, "KWD"],
    [100_000_000_000_000, "JPY"],
  ] as const)("round-trips %s minor units in %s", (minor, currency) => {
    expect(
      sourceMajorToMinor(sourceMinorToMajor(minor, currency), currency),
    ).toBe(minor);
  });

  it("preserves exact large whole-cent values and the existing float-noise tolerance", () => {
    expect(wholeCentToMinor(10_000_000.03)).toBe(1_000_000_003n);
    expect(wholeCentToMinor(90_071_992_547_409.9)).toBe(9_007_199_254_740_990n);
    expect(wholeCentToMinor(0.1 + 0.2)).toBe(30n);
    expect(sourceMajorToMinor(0.1 + 0.2, "EUR")).toBe(30);
  });

  it("refuses fractional, unsafe and out-of-range minor units", () => {
    expect(() => wholeCentToMinor(10_000_000.031)).toThrow(RangeError);
    expect(() => wholeCentToMinor(8_000_000_000_000.061)).toThrow(RangeError);
    expect(() => wholeCentToMinor(1e14)).toThrow(RangeError);
    expect(() => sourceMajorToMinor(10_000_000.031, "EUR")).toThrow(RangeError);
    expect(() => sourceMajorToMinor(100_000_000_000.001, "KWD")).toThrow(
      RangeError,
    );
  });
});
