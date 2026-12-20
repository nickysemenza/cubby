import { describe, expect, it } from "vite-plus/test";

import {
  buildMatrixTsv,
  formatCompactMatrixCurrency,
  formatSharePercent,
  sortFlattenedMatrixRows,
} from "./matrix-export";
import type { FlattenedMatrixRow } from "./matrix-tree";

describe("formatSharePercent", () => {
  it("formats whole shares, tiny non-zero shares, and zero denominators", () => {
    expect(formatSharePercent(50, 200)).toBe("25%");
    expect(formatSharePercent(0.2, 200)).toBe("<1%");
    expect(formatSharePercent(-0.2, 200)).toBe(">-1%");
    expect(formatSharePercent(0, 200)).toBe("0%");
    expect(formatSharePercent(10, 0)).toBe("—");
  });
});

describe("formatCompactMatrixCurrency", () => {
  it("omits repeated currency symbols by default and compacts larger amounts for 38px cells", () => {
    expect(formatCompactMatrixCurrency(0)).toBe("0");
    expect(formatCompactMatrixCurrency(0.4)).toBe("<1");
    expect(formatCompactMatrixCurrency(-0.4)).toBe("−<1");
    expect(formatCompactMatrixCurrency(0.12, { showSymbol: true })).toBe("<$1");
    expect(formatCompactMatrixCurrency(-0.12, { showSymbol: true })).toBe(
      "−<$1",
    );
    expect(formatCompactMatrixCurrency(0, { showSymbol: true })).toBe("$0");
    expect(formatCompactMatrixCurrency(569)).toBe("569");
    expect(formatCompactMatrixCurrency(999.6)).toBe("1k");
    expect(formatCompactMatrixCurrency(1240)).toBe("1.2k");
    expect(formatCompactMatrixCurrency(9279)).toBe("9.3k");
    expect(formatCompactMatrixCurrency(9960)).toBe("10k");
    expect(formatCompactMatrixCurrency(17739)).toBe("18k");
    expect(formatCompactMatrixCurrency(216561)).toBe("217k");
    expect(formatCompactMatrixCurrency(-320)).toBe("−320");
    expect(formatCompactMatrixCurrency(-1450)).toBe("−1.5k");
    expect(formatCompactMatrixCurrency(999_600)).toBe("1M");
    expect(formatCompactMatrixCurrency(1_250_000)).toBe("1.3M");
    expect(formatCompactMatrixCurrency(17739, { showSymbol: true })).toBe(
      "$18k",
    );
  });
});

describe("buildMatrixTsv", () => {
  it("serializes headers, indented tree rows, escaping, and footer rows", () => {
    const tsv = buildMatrixTsv({
      cornerLabel: "Category",
      leadingHeaders: ["Total"],
      columnHeaders: ["Home", "Food & Drink"],
      rows: [
        {
          depth: 0,
          label: "Household",
          leadingValues: ["$120"],
          cellValues: ["$100", "$20"],
        },
        {
          depth: 1,
          label: "Cleaning\tSupplies",
          leadingValues: ["$100"],
          cellValues: ["$100", ""],
        },
      ],
      footerRows: [
        {
          label: "Booked spend",
          leadingValues: ["$120"],
          cellValues: ["$100", "$20"],
        },
      ],
    });

    expect(tsv).toBe(
      [
        "Category\tTotal\tHome\tFood & Drink",
        "Household\t$120\t$100\t$20",
        '"  Cleaning\tSupplies"\t$100\t$100\t',
        "Booked spend\t$120\t$100\t$20",
      ].join("\n"),
    );
  });
});

describe("sortFlattenedMatrixRows", () => {
  const mkRow = (
    id: string,
    depth: number,
  ): FlattenedMatrixRow<{ id: string }> => ({
    id,
    depth,
    hasChildren: depth === 0,
    childCount: depth === 0 ? 1 : 0,
    expanded: depth === 0,
    matched: true,
    data: { id },
  });

  it("sorts siblings by numeric score while keeping children attached to their parents", () => {
    const rows = [
      mkRow("p1", 0),
      mkRow("p1-a", 1),
      mkRow("p1-b", 1),
      mkRow("p2", 0),
      mkRow("p2-a", 1),
      mkRow("p3", 0),
    ];
    const scores: Record<string, number | null> = {
      p1: 100,
      "p1-a": 20,
      "p1-b": 80,
      p2: 300,
      "p2-a": 300,
      p3: null,
    };

    expect(
      sortFlattenedMatrixRows(rows, (r) => scores[r.id] ?? null, "desc").map(
        (r) => r.id,
      ),
    ).toEqual(["p2", "p2-a", "p1", "p1-b", "p1-a", "p3"]);

    expect(
      sortFlattenedMatrixRows(rows, (r) => scores[r.id] ?? null, "asc").map(
        (r) => r.id,
      ),
    ).toEqual(["p1", "p1-a", "p1-b", "p2", "p2-a", "p3"]);
  });
});
