import { describe, expect, it } from "vite-plus/test";

import { AppError } from "~/server/errors/app-error";

import type { ExpensePlotDimension } from "./expense-drill";
import { planExpensePivotTree, type ExpensePivotAggRow } from "./expense-pivot";
import { buildTimeSpine } from "./spine";

function makeDenseThreeWayRows(
  cCount: number,
  vCount: number,
  pCount: number,
  bucketKey: string,
): ExpensePivotAggRow[] {
  const rows: ExpensePivotAggRow[] = [];
  let grandCents = 0;
  let grandCount = 0;

  for (let c = 0; c < cCount; c++) {
    let cCents = 0;
    let cCountAcc = 0;
    for (let v = 0; v < vCount; v++) {
      let vCents = 0;
      let vCountAcc = 0;
      for (let p = 0; p < pCount; p++) {
        const cents = 100 + c * 10 + v + p;
        vCents += cents;
        vCountAcc += 1;
        rows.push(
          {
            depth: 3,
            bucketKey,
            keys: [`CAT-${c}`, `VND-${v}`, `PRJ-${p}`],
            labels: [`Cat ${c}`, `Vendor ${v}`, `Project ${p}`],
            grossCents: cents,
            creditsCents: 0,
            netCents: cents,
            grossCount: 1,
            creditsCount: 0,
            netCount: 1,
            unpricedCount: 0,
          },
          {
            depth: 3,
            bucketKey: null,
            keys: [`CAT-${c}`, `VND-${v}`, `PRJ-${p}`],
            labels: [`Cat ${c}`, `Vendor ${v}`, `Project ${p}`],
            grossCents: cents,
            creditsCents: 0,
            netCents: cents,
            grossCount: 1,
            creditsCount: 0,
            netCount: 1,
            unpricedCount: 0,
          },
        );
      }
      cCents += vCents;
      cCountAcc += vCountAcc;
      rows.push(
        {
          depth: 2,
          bucketKey,
          keys: [`CAT-${c}`, `VND-${v}`],
          labels: [`Cat ${c}`, `Vendor ${v}`],
          grossCents: vCents,
          creditsCents: 0,
          netCents: vCents,
          grossCount: vCountAcc,
          creditsCount: 0,
          netCount: vCountAcc,
          unpricedCount: 0,
        },
        {
          depth: 2,
          bucketKey: null,
          keys: [`CAT-${c}`, `VND-${v}`],
          labels: [`Cat ${c}`, `Vendor ${v}`],
          grossCents: vCents,
          creditsCents: 0,
          netCents: vCents,
          grossCount: vCountAcc,
          creditsCount: 0,
          netCount: vCountAcc,
          unpricedCount: 0,
        },
      );
    }
    grandCents += cCents;
    grandCount += cCountAcc;
    rows.push(
      {
        depth: 1,
        bucketKey,
        keys: [`CAT-${c}`],
        labels: [`Cat ${c}`],
        grossCents: cCents,
        creditsCents: 0,
        netCents: cCents,
        grossCount: cCountAcc,
        creditsCount: 0,
        netCount: cCountAcc,
        unpricedCount: 0,
      },
      {
        depth: 1,
        bucketKey: null,
        keys: [`CAT-${c}`],
        labels: [`Cat ${c}`],
        grossCents: cCents,
        creditsCents: 0,
        netCents: cCents,
        grossCount: cCountAcc,
        creditsCount: 0,
        netCount: cCountAcc,
        unpricedCount: 0,
      },
    );
  }

  rows.push(
    {
      depth: 0,
      bucketKey,
      keys: [],
      labels: [],
      grossCents: grandCents,
      creditsCents: 0,
      netCents: grandCents,
      grossCount: grandCount,
      creditsCount: 0,
      netCount: grandCount,
      unpricedCount: 0,
    },
    {
      depth: 0,
      bucketKey: null,
      keys: [],
      labels: [],
      grossCents: grandCents,
      creditsCents: 0,
      netCents: grandCents,
      grossCount: grandCount,
      creditsCount: 0,
      netCount: grandCount,
      unpricedCount: 0,
    },
  );
  return rows;
}

describe("expense pivot memory bounds (C) and dense 3-way topN (F)", () => {
  const dimensions: readonly ExpensePlotDimension[] = [
    "spendingCategory",
    "vendor",
    "project",
  ];

  it("handles 3,000 three-way groups over 5 years of daily buckets without dense pre-allocation OOM", () => {
    const fiveYearDaily = buildTimeSpine("2020-01-01", "2024-12-31", "day");
    expect(fiveYearDaily.buckets.length).toBeGreaterThan(1800);

    // 10 x 15 x 20 = 3,000 leaf combinations (sparse in bucket 2024-06-15).
    const rows = makeDenseThreeWayRows(10, 15, 20, "2024-06-15");

    let err: unknown;
    try {
      planExpensePivotTree({
        dimensions,
        metric: "expense.spending_net",
        topN: 7,
        spine: fiveYearDaily,
        compareSpine: null,
        currentRows: rows,
        previousRows: null,
      });
    } catch (caught) {
      err = caught;
    }

    expect(err).toBeInstanceOf(AppError);
    expect((err as AppError).reason).toBe("CONSTRAINT_VIOLATION");
    expect((err as AppError).message).toMatch(/100,000-cell limit/i);
  });

  it("enforces pre-allocation input row and input group limits", () => {
    const spine = buildTimeSpine("2025-01-01", "2025-03-31", "month");
    const rows = makeDenseThreeWayRows(3, 3, 3, "2025-01");

    expect(() =>
      planExpensePivotTree({
        dimensions,
        metric: "expense.spending_net",
        topN: 7,
        spine,
        compareSpine: null,
        currentRows: rows,
        previousRows: null,
        bounds: { maxInputRows: 10 },
      }),
    ).toThrow(/row input limit/i);

    expect(() =>
      planExpensePivotTree({
        dimensions,
        metric: "expense.spending_net",
        topN: 7,
        spine,
        compareSpine: null,
        currentRows: rows,
        previousRows: null,
        bounds: { maxInputGroups: 5 },
      }),
    ).toThrow(/group input limit/i);
  });

  it("folds prior-only groups before applying the exact output cell limit", () => {
    const spine = buildTimeSpine("2025-01-01", "2025-01-31", "month");
    const compareSpine = buildTimeSpine("2024-12-01", "2024-12-31", "month");
    const currentRows = makeDenseThreeWayRows(1, 1, 1, "2025-01").filter(
      (row) => row.depth < 2,
    );
    const previousRows = makeDenseThreeWayRows(3, 1, 1, "2024-12")
      .filter((row) => row.depth < 2)
      .map((row) => ({ ...row, keys: row.keys.map((key) => `prior-${key}`) }));
    const input = {
      dimensions: ["spendingCategory"] as const,
      metric: "expense.spending_net" as const,
      topN: 10_000,
      spine,
      compareSpine,
      currentRows,
      previousRows,
    };
    expect(
      planExpensePivotTree({ ...input, bounds: { maxCells: 6 } }).entries,
    ).toHaveLength(3);
    expect(() =>
      planExpensePivotTree({ ...input, bounds: { maxCells: 5 } }),
    ).toThrow(/cell limit/i);
    expect(() =>
      planExpensePivotTree({ ...input, bounds: { maxInputGroups: 3 } }),
    ).toThrow(/group input limit/i);
  });

  it("succeeds on dense 3-way pivots at default topN=7 for net spend and spending_count with comparison", () => {
    const spine = buildTimeSpine("2025-01-01", "2025-03-31", "month");
    const compareSpine = buildTimeSpine("2024-10-01", "2024-12-31", "month");

    // 10 x 10 x 10 at topN=7 produces 1 + 7 + 49 = 57 Other specs (previously crashed at > 50).
    const netRows = makeDenseThreeWayRows(10, 10, 10, "2025-01");
    const netPlan = planExpensePivotTree({
      dimensions,
      metric: "expense.spending_net",
      topN: 7,
      spine,
      compareSpine: null,
      currentRows: netRows,
      previousRows: null,
    });
    expect(netPlan.otherCountSpecs).toHaveLength(57);

    // 5 x 8 x 9 spending_count with comparison at topN=7.
    const countCurrent = makeDenseThreeWayRows(5, 8, 9, "2025-01");
    const countPrev = makeDenseThreeWayRows(5, 8, 9, "2024-10");
    const countPlan = planExpensePivotTree({
      dimensions,
      metric: "expense.spending_count",
      topN: 7,
      spine,
      compareSpine,
      currentRows: countCurrent,
      previousRows: countPrev,
    });
    expect(countPlan.otherCountSpecs.length).toBeGreaterThan(0);
    expect(countPlan.compareOtherCountSpecs.length).toBeGreaterThan(0);

    // Explicit maxOtherLookups override still enforces when requested.
    expect(() =>
      planExpensePivotTree({
        dimensions,
        metric: "expense.spending_net",
        topN: 7,
        spine,
        compareSpine: null,
        currentRows: netRows,
        previousRows: null,
        bounds: { maxOtherLookups: 5 },
      }),
    ).toThrow(/Other-group lookups/i);
  });
});
