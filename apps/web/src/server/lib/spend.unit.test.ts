import { describe, expect, it } from "vite-plus/test";

import { splitExpenseSpend } from "./spend";

describe("splitExpenseSpend", () => {
  it("returns all zeroes for an empty list", () => {
    expect(splitExpenseSpend([])).toEqual({
      actual: 0,
      committed: 0,
      credits: 0,
      net: 0,
    });
  });

  it("classifies actual (positive, not future)", () => {
    const split = splitExpenseSpend([
      { cost: 100, future: false },
      { cost: 250, future: false },
    ]);
    expect(split).toEqual({
      actual: 350,
      committed: 0,
      credits: 0,
      net: 350,
    });
  });

  it("classifies committed (positive, future)", () => {
    const split = splitExpenseSpend([
      { cost: 100, future: false },
      { cost: 400, future: true },
    ]);
    expect(split).toEqual({
      actual: 100,
      committed: 400,
      credits: 0,
      net: 500,
    });
  });

  it("treats negative expenses as credits (positive magnitude) that offset net", () => {
    // A project credit is a negative, future row.
    const split = splitExpenseSpend([
      { cost: 60_000, future: false },
      { cost: 46_600, future: true },
      { cost: -50_000, future: true },
      { cost: -25_000, future: true },
    ]);
    expect(split.actual).toBe(60_000);
    expect(split.committed).toBe(46_600);
    expect(split.credits).toBe(75_000);
    expect(split.net).toBe(60_000 + 46_600 - 75_000);
  });

  it("ignores null and zero costs", () => {
    const split = splitExpenseSpend([
      { cost: null, future: false },
      { cost: 0, future: true },
      { cost: 42, future: false },
    ]);
    expect(split).toEqual({
      actual: 42,
      committed: 0,
      credits: 0,
      net: 42,
    });
  });

  it("net always equals actual + committed − credits (matches rollup.spent)", () => {
    const expenses = [
      { cost: 10, future: false },
      { cost: 20, future: true },
      { cost: -5, future: false },
      { cost: null, future: false },
    ];
    const split = splitExpenseSpend(expenses);
    const rawSum = expenses.reduce((t, p) => t + (p.cost ?? 0), 0);
    expect(split.net).toBe(rawSum);
    expect(split.net).toBe(split.actual + split.committed - split.credits);
  });
});
