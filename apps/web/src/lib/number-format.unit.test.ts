import { describe, expect, it } from "vite-plus/test";

import {
  formatCount,
  formatCurrency,
  formatCurrencyRange,
} from "~/lib/number-format";

// Cross-platform parity with Rust (`display_format.rs`) and Swift
// (`ValueFormatTests`) is pinned by `display-format.json` in
// `display-format.unit.test.ts`; these cases cover TS-specific precision and
// edge options directly.

describe("formatCurrency", () => {
  it("handles zero, negative zero, signs, and non-finite inputs", () => {
    expect(formatCurrency(0)).toBe("$0");
    expect(formatCurrency(-0)).toBe("$0");
    expect(formatCurrency(-5)).toBe("-$5");
    expect(formatCurrency(1234.56)).toBe("$1,234.56");
    expect(formatCurrency(Number.NaN)).toBe("$NaN");
    expect(formatCurrency(Number.POSITIVE_INFINITY)).toBe("$∞");
    expect(formatCurrency(Number.NEGATIVE_INFINITY)).toBe("-$∞");
  });

  it("drops a whole-dollar .00 unless a column asks for fixed cents", () => {
    expect(formatCurrency(2270)).toBe("$2,270");
    expect(formatCurrency(2270.5)).toBe("$2,270.50");
    expect(formatCurrency(2270, 2, { fixedCents: true })).toBe("$2,270.00");
    expect(formatCurrency(-0, 2, { fixedCents: true })).toBe("$0.00");
  });

  it("uses a signed threshold for nonzero sub-precision values and half-away-from-zero rounding", () => {
    expect(formatCurrency(0.004)).toBe("<$0.01");
    expect(formatCurrency(-0.004)).toBe("-<$0.01");
    expect(formatCurrency(0.005)).toBe("<$0.01");
    expect(formatCurrency(-0.005)).toBe("-<$0.01");
    expect(formatCurrency(0.0099)).toBe("<$0.01");
    expect(formatCurrency(0.01)).toBe("$0.01");
    expect(formatCurrency(-0.01)).toBe("-$0.01");
    expect(formatCurrency(1.005)).toBe("$1.01");
    expect(formatCurrency(2.675)).toBe("$2.68");
    expect(formatCurrency(-2.675)).toBe("-$2.68");
    expect(formatCurrency(1.995)).toBe("$2");
    expect(formatCurrency(9.995)).toBe("$10");
    expect(formatCurrency(99.995)).toBe("$100");
    expect(formatCurrency(999.995)).toBe("$1,000");
    expect(formatCurrency(999_999.995)).toBe("$1,000,000");
    expect(formatCurrency(0.0004, 4)).toBe("$0.0004");
    expect(formatCurrency(0.00001, 4)).toBe("<$0.0001");
    expect(formatCurrency(Number.MIN_VALUE)).toBe("<$0.01");
    expect(formatCurrency(Number.EPSILON)).toBe("<$0.01");
    expect(formatCurrency(1e21)).toBe("$1,000,000,000,000,000,000,000");
    expect(formatCurrency(1.5e21)).toBe("$1,500,000,000,000,000,000,000");
    expect(formatCurrency(Number.MIN_VALUE, 324)).toMatch(/^\$0\.0+5$/);
  });

  it("respects custom decimals and minimumFractionDigits", () => {
    expect(formatCurrency(12, 0)).toBe("$12");
    expect(formatCurrency(12.5, 2, { minimumFractionDigits: 0 })).toBe("$12.5");
    expect(formatCurrency(12, 2, { minimumFractionDigits: 0 })).toBe("$12");
    expect(formatCurrency(1.23456, 6, { minimumFractionDigits: 4 })).toBe(
      "$1.23456",
    );
    expect(formatCurrency(1.2, 1, { minimumFractionDigits: 3 })).toBe("$1.200");
    expect(formatCurrency(1.2, 0, { minimumFractionDigits: 2 })).toBe("$1.20");
    // Quantum boundaries: every 10^-d quantum stays >= quantum, never "<".
    for (let digits = 0; digits <= 6; digits += 1) {
      const quantum = Number(`1e-${digits}`);
      expect(formatCurrency(quantum, digits)).not.toContain("<");
    }
  });
});

describe("formatCount", () => {
  it("trims trailing zeros, groups thousands, and handles non-finite inputs", () => {
    expect(formatCount(0, 2)).toBe("0");
    expect(formatCount(-0, 2)).toBe("0");
    expect(formatCount(1234.5, 2)).toBe("1,234.5");
    expect(formatCount(1234.567, 2)).toBe("1,234.57");
    expect(formatCount(0.004, 2)).toBe("0");
    expect(formatCount(-0.004, 2)).toBe("0");
    expect(formatCount(Number.NaN, 2)).toBe("NaN");
    expect(formatCount(Number.POSITIVE_INFINITY, 2)).toBe("∞");
    expect(formatCount(Number.NEGATIVE_INFINITY, 2)).toBe("-∞");
  });
});

describe("formatCurrencyRange", () => {
  it("prints a single figure when upper is missing or rounds identically, otherwise joins with an en dash", () => {
    expect(formatCurrencyRange(3.2, undefined)).toBe("$3.20");
    expect(formatCurrencyRange(3.2, 3.2)).toBe("$3.20");
    expect(formatCurrencyRange(3.2, 4.1)).toBe("$3.20–$4.10");
    expect(formatCurrencyRange(0, 0.004)).toBe("$0–<$0.01");
    expect(formatCurrencyRange(1.005, 1.0049999)).toBe("$1.01–$1");
    expect(formatCurrencyRange(1, Number.POSITIVE_INFINITY)).toBe("$1–$∞");
  });
});
