import { describe, expect, it } from "vitest";

import {
  formatCount,
  formatCurrency,
  formatCurrencyRange,
} from "~/lib/number-format";
import { wasmFormat } from "~/lib/wasm";

// The TypeScript currency/count formatters mirror recipebridge
// `display_format.rs` so the shell never loads the WASM for them. These cases
// pin the TypeScript output to the real WASM output, edge cases included.

const EDGE_VALUES = [
  0,
  -0,
  1,
  -1,
  0.1,
  0.1 + 0.2,
  1 / 3,
  -2 / 3,
  0.5,
  -0.5,
  1.5,
  2.5,
  0.001,
  0.004999,
  0.005,
  -0.005,
  0.0099,
  0.01,
  -0.01,
  0.015,
  1.005,
  2.675,
  1.995,
  9.995,
  99.995,
  999.995,
  999_999.995,
  0.999,
  0.9999,
  999.999,
  1234.5,
  -1234.5,
  1_234_567.891,
  -1_234_567.891,
  12_345_678_901_234,
  Number.MAX_SAFE_INTEGER,
  1e20,
  1e21,
  1.5e21,
  -9.87e25,
  1e-6,
  1e-7,
  5e-7,
  1.23e-8,
  -4.56e-12,
  Number.EPSILON,
  Number.MIN_VALUE,
  Number.MAX_VALUE,
  Number.NaN,
  Number.POSITIVE_INFINITY,
  Number.NEGATIVE_INFINITY,
];

// Each power-of-ten display quantum, and the doubles just either side of it.
const QUANTUM_VALUES = Array.from({ length: 13 }, (_, digits) => {
  const quantum = Number(`1e-${digits}`);
  return [quantum, quantum * (1 - 2 ** -52), quantum * (1 + 2 ** -52)];
}).flat();

// Deterministic synthetic sweep across magnitudes and signs.
function sweep(count: number): number[] {
  let seed = 0x2545_f491;
  const next = () => {
    seed = (Math.imul(seed, 1_103_515_245) + 12_345) >>> 0;
    return seed / 2 ** 32;
  };
  return Array.from({ length: count }, () => {
    const magnitude = 10 ** Math.floor(next() * 24 - 12);
    const value = next() * magnitude;
    return next() < 0.3 ? -value : value;
  });
}

const VALUES = [...EDGE_VALUES, ...QUANTUM_VALUES, ...sweep(2000)];

describe("formatCurrency matches the WASM formatter", () => {
  const precisions: [decimals: number, minimum?: number][] = [
    [2],
    [0],
    [1],
    [3],
    [4],
    [6, 4],
    [10],
    [20],
    [324],
    [2, 0],
    [1, 3],
    [0, 2],
  ];
  it.each(precisions)("decimals %s, minimum %s", (decimals, minimum) => {
    for (const value of VALUES) {
      const min = minimum ?? Math.min(2, decimals);
      expect(
        formatCurrency(value, decimals, { minimumFractionDigits: minimum }),
        `${value}`,
      ).toBe(wasmFormat.format_currency(value, min, Math.max(decimals, min)));
    }
  });
});

describe("formatCount matches the WASM formatter", () => {
  it.each([0, 1, 2, 3, 4, 10, 20])("decimals %s", (decimals) => {
    for (const value of VALUES) {
      expect(formatCount(value, decimals), `${value}`).toBe(
        wasmFormat.format_count(value, decimals),
      );
    }
  });
});

describe("formatCurrencyRange matches the WASM formatter", () => {
  const pairs: [number, number | undefined][] = [
    [3.2, undefined],
    [3.2, 4.1],
    [3.2, 3.2],
    [0, 0],
    [-0, 0],
    [0, 0.004],
    [0.004, 0.006],
    [-1.5, 2.5],
    [1_234.5, 9_876_543.21],
    [Number.NaN, Number.NaN],
    [Number.NaN, undefined],
    [1, Number.POSITIVE_INFINITY],
    [Number.NEGATIVE_INFINITY, Number.NEGATIVE_INFINITY],
    [1.005, 1.0049999],
  ];
  it.each(pairs)("%s..%s", (lower, upper) => {
    expect(formatCurrencyRange(lower, upper)).toBe(
      wasmFormat.format_currency_range(lower, upper),
    );
  });

  it("matches across the synthetic sweep", () => {
    const values = sweep(400);
    for (let index = 0; index + 1 < values.length; index += 2) {
      const [lower = 0, upper] = values.slice(index, index + 2);
      expect(formatCurrencyRange(lower, upper)).toBe(
        wasmFormat.format_currency_range(lower, upper),
      );
    }
  });
});
