import { describe, expect, it } from "vite-plus/test";
import {
  allocateProportionalMinor,
  currencyMinorDigits,
  formatFxRate,
  formatSourceMoney,
  sourceMajorToMinor,
  sourceMinorToMajor,
} from "./money";

const sum = (values: readonly bigint[]) =>
  values.reduce((total, value) => total + value, 0n);

describe("currencyMinorDigits", () => {
  it("knows zero-, two- and three-decimal currencies", () => {
    expect(currencyMinorDigits("JPY")).toBe(0);
    expect(currencyMinorDigits("krw")).toBe(0);
    expect(currencyMinorDigits("EUR")).toBe(2);
    expect(currencyMinorDigits("CAD")).toBe(2);
    expect(currencyMinorDigits("KWD")).toBe(3);
    expect(currencyMinorDigits("TND")).toBe(3);
  });
});

describe("source money conversion", () => {
  it("converts major amounts to exact minor units per currency", () => {
    expect(sourceMajorToMinor(563.5, "EUR")).toBe(56350);
    expect(sourceMajorToMinor(0.1 + 0.2, "EUR")).toBe(30);
    expect(sourceMajorToMinor(1000, "JPY")).toBe(1000);
    expect(sourceMajorToMinor(12.345, "KWD")).toBe(12345);
    expect(sourceMajorToMinor(-4.2, "GBP")).toBe(-420);
    expect(Object.is(sourceMajorToMinor(-0, "EUR"), 0)).toBe(true);
  });

  it("refuses amounts finer than the currency's minor unit or out of range", () => {
    expect(() => sourceMajorToMinor(10.5, "JPY")).toThrow(RangeError);
    expect(() => sourceMajorToMinor(1.005, "EUR")).toThrow(RangeError);
    expect(() => sourceMajorToMinor(1.0005, "KWD")).toThrow(RangeError);
    expect(() => sourceMajorToMinor(Number.NaN, "EUR")).toThrow(RangeError);
    expect(() => sourceMajorToMinor(2e12, "EUR")).toThrow(RangeError);
  });

  it("converts minor units back to major amounts", () => {
    expect(sourceMinorToMajor(56350, "EUR")).toBe(563.5);
    expect(sourceMinorToMajor(1000, "JPY")).toBe(1000);
    expect(sourceMinorToMajor(12345, "KWD")).toBe(12.345);
    expect(() => sourceMinorToMajor(1.5, "EUR")).toThrow(RangeError);
    expect(() => sourceMinorToMajor(100_000_000_000_001, "EUR")).toThrow(
      RangeError,
    );
  });
});

describe("formatSourceMoney", () => {
  it("renders exact currency decimals with a symbol where unambiguous", () => {
    expect(formatSourceMoney(56350, "EUR")).toBe("€563.50");
    expect(formatSourceMoney(1000, "JPY")).toBe("¥1,000");
    expect(formatSourceMoney(1234567, "KRW")).toBe("₩1,234,567");
    expect(formatSourceMoney(12345, "KWD")).toBe("12.345 KWD");
    expect(formatSourceMoney(5, "GBP")).toBe("£0.05");
    expect(formatSourceMoney(123456, "CHF")).toBe("CHF 1,234.56");
    expect(formatSourceMoney(999, "CAD")).toBe("CA$9.99");
    expect(formatSourceMoney(150000, "SEK")).toBe("1,500 SEK");
  });

  it("leads negative amounts with a minus sign", () => {
    expect(formatSourceMoney(-420, "GBP")).toBe("-£4.20");
    expect(formatSourceMoney(-1500, "JPY")).toBe("-¥1,500");
    expect(formatSourceMoney(-1, "KWD")).toBe("-0.001 KWD");
  });
});

describe("formatFxRate", () => {
  it("reads forward rates to four decimals", () => {
    expect(formatFxRate(1.16270_4, "EUR")).toBe("1 EUR = 1.1627 USD");
    expect(formatFxRate(0.1, "SEK")).toBe("1 SEK = 0.1000 USD");
  });

  it("inverts small rates to four significant figures", () => {
    expect(formatFxRate(1 / 148.5, "JPY")).toBe("1 USD = 148.5 JPY");
    expect(formatFxRate(1 / 1380.4, "KRW")).toBe("1 USD = 1,380 KRW");
    expect(formatFxRate(1 / 17.25, "MXN")).toBe("1 USD = 17.25 MXN");
    expect(formatFxRate(1 / 25_450.7, "VND")).toBe("1 USD = 25,451 VND");
  });

  it("refuses non-positive rates", () => {
    expect(() => formatFxRate(0, "EUR")).toThrow(RangeError);
    expect(() => formatFxRate(Number.POSITIVE_INFINITY, "EUR")).toThrow(
      RangeError,
    );
  });
});

describe("allocateProportionalMinor", () => {
  it("pro-rates a EUR order's USD settlement by largest remainder", () => {
    // €436.90 / €26.70 / €99.90 settled as $655.18. Exact shares are
    // 50797.84 / 3104.40 / 11615.35 cents; the one leftover cent goes to the
    // largest remainder (the second line).
    const result = allocateProportionalMinor(65518n, [43690n, 2670n, 9990n]);
    expect(result).toEqual([50798n, 3105n, 11615n]);
    expect(sum(result)).toBe(65518n);
  });

  it("keeps whole shares and zero weights untouched", () => {
    expect(allocateProportionalMinor(1000n, [1n, 1n, 2n, 0n])).toEqual([
      250n,
      250n,
      500n,
      0n,
    ]);
    expect(allocateProportionalMinor(100n, [1n, 1n, 1n])).toEqual([
      34n,
      33n,
      33n,
    ]);
  });

  it("allocates discount lines in signed proportion", () => {
    // $100 + $50 - $15 discount, settled as $121.50.
    const result = allocateProportionalMinor(12150n, [10000n, 5000n, -1500n]);
    expect(result).toEqual([9000n, 4500n, -1350n]);
    expect(sum(result)).toBe(12150n);

    const uneven = allocateProportionalMinor(9999n, [2999n, 1001n, -333n, 0n]);
    expect(sum(uneven)).toBe(9999n);
    expect(uneven[2]! < 0n).toBe(true);
    expect(uneven[3]).toBe(0n);
  });

  it("allocates negative targets (refunds) exactly", () => {
    const result = allocateProportionalMinor(-1001n, [1n, 1n, 1n]);
    expect(result).toEqual([-333n, -334n, -334n]);
    expect(sum(result)).toBe(-1001n);
  });

  it("handles a negative weight total and empty or all-zero weights", () => {
    expect(allocateProportionalMinor(-300n, [-1n, -2n])).toEqual([
      -100n,
      -200n,
    ]);
    expect(allocateProportionalMinor(0n, [])).toEqual([]);
    expect(allocateProportionalMinor(0n, [0n, 0n])).toEqual([0n, 0n]);
    expect(() => allocateProportionalMinor(1n, [0n, 0n])).toThrow(RangeError);
    expect(() => allocateProportionalMinor(1n, [])).toThrow(RangeError);
  });
});
