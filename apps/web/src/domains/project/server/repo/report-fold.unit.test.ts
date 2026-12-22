import {
  projectReportCell,
  projectReportEstimate,
  projectReportOutline,
  projectReportPhase,
} from "@cubby/schemas/project-report";
import { sumBy } from "es-toolkit";
import { describe, expect, it } from "vite-plus/test";

import { foldProjectReport, monthSpan, phaseOfCell } from "./report-fold";

let next = 0;
const CODES = "ABCDEFGHJK";
const cell = (input: {
  trade: string | null;
  net: number;
  date?: string | null;
  costType?: string;
  planned?: boolean;
  expenseId?: string;
  vendorId?: string;
  vendorName?: string;
}) =>
  projectReportCell.parse({
    expenseId: `EXP-AAA${CODES[next++ % CODES.length]}`,
    name: "Synthetic line",
    costType: "materials",
    date: "2030-01-10",
    planned: false,
    vendorId: null,
    vendorName: null,
    ...input,
  });
const phase = (
  key: string,
  startDate: string,
  endDate: string,
  trades: string[],
) => ({
  key,
  name: key,
  startDate,
  endDate,
  trades,
  workedBy: "self",
  description: "Synthetic phase",
});
const outline = projectReportOutline.parse({
  lead: "Synthetic outline.",
  phases: [
    phase("rough", "2030-01-01", "2030-01-31", ["plumbing", "electrical"]),
    phase("finish", "2030-03-01", "2030-03-31", ["plumbing"]),
  ],
});
const line = (
  trade: string,
  likely: number,
  phaseKey: string | null = null,
  materials: number | null = null,
) => ({
  trade,
  phaseKey,
  description: "Synthetic price",
  low: likely / 2,
  likely,
  high: likely * 2,
  materials,
  reasoning: "Synthetic",
});
const estimateOf = (lines: ReturnType<typeof line>[]) => ({
  basis: { location: "Testville", pricedAsOf: "2030" },
  lines,
  gcMarkup: { low: 10, likely: 20, high: 30, reasoning: "Synthetic" },
});

describe("project report folds", () => {
  const cells = [
    cell({ trade: "plumbing", net: 100.1 }),
    cell({ trade: "plumbing", net: 200.2, date: "2030-02-25" }),
    cell({ trade: "plumbing", net: 5, date: null }),
    cell({ trade: "electrical", net: -30.05, date: null }),
    cell({ trade: "electrical", net: 80, costType: "tools" }),
    cell({ trade: "appliances", net: 500 }),
    cell({ trade: "plumbing", net: 9_000, planned: true }),
    cell({ trade: null, net: 0.07 }),
  ];
  const report = foldProjectReport(
    cells,
    outline,
    projectReportEstimate.parse(
      estimateOf([
        line("plumbing", 1000, "rough"),
        line("electrical", 600, "rough"),
        line("drywall", 400),
      ]),
    ),
  );

  it("reconciles trades, months and phases to one paid net", () => {
    expect(report.net).toBe(855.32);
    expect(report.committed).toBe(9_000);
    expect(sumBy(report.trades, (row) => row.net)).toBeCloseTo(855.32, 6);
    expect(
      sumBy(report.monthly, (value) => value) + report.undated,
    ).toBeCloseTo(855.32, 6);
    expect(
      sumBy(report.phases, (row) => row.net) + report.unphased,
    ).toBeCloseTo(855.32, 6);
    for (const row of report.trades)
      expect(row.materials + row.services + row.tools).toBeCloseTo(row.net, 6);
  });

  it("places spend by trade, then window, then the nearest phase", () => {
    const place = (trade: string | null, date: string | null) =>
      phaseOfCell(outline.phases, cell({ trade, net: 1, date }));
    expect(place("plumbing", "2030-01-15")).toBe("rough");
    expect(place("plumbing", "2030-02-25")).toBe("finish");
    expect(place("plumbing", null)).toBeNull();
    expect(place("electrical", null)).toBe("rough");
    expect(place("drywall", "2030-01-15")).toBeNull();
    expect(place(null, "2030-01-15")).toBeNull();
  });

  it("compares the same scope, with appliances equal and tools apart", () => {
    expect(report.comparison).toEqual({
      lines: { low: 1000, likely: 2000, high: 4000 },
      passThrough: 500,
      tools: 80,
      paid: 855.25,
      direct: { low: 1500, likely: 2500, high: 4500 },
      gcMarkup: { low: 100, likely: 400, high: 1200 },
      withGc: { low: 1600, likely: 2900, high: 5700 },
      savedAfterTools: { low: 644.75, likely: 1644.75, high: 3644.75 },
      savedBeforeTools: { low: 724.75, likely: 1724.75, high: 3724.75 },
      uncovered: [{ label: "No trade", net: 0.07 }],
    });
  });

  it("shows spend placed outside its phase's dates and unplaced prices", () => {
    expect(report.phases).toMatchObject([
      { key: "rough", outsideDates: -30.05, handsOff: { likely: 1600 } },
      { key: "finish", outsideDates: 200.2, handsOff: null },
    ]);
    expect(report.unphasedHandsOff).toMatchObject({ likely: 400 });
  });

  it("splits each phase by vendor and type, and prices it on the same scope", () => {
    const [rough, finish] = foldProjectReport(
      [
        cell({
          trade: "plumbing",
          net: 900,
          costType: "services",
          vendorId: "VEN-AAAA",
          vendorName: "Synthetic Plumbing",
        }),
        cell({
          trade: "plumbing",
          net: 300,
          vendorId: "VEN-AAAA",
          vendorName: "Synthetic Plumbing",
        }),
        cell({ trade: "plumbing", net: 40, costType: "tools" }),
        cell({ trade: "drywall", net: 25, expenseId: "EXP-BBBB" }),
        cell({ trade: "appliances", net: 500, expenseId: "EXP-CCCC" }),
      ],
      projectReportOutline.parse({
        ...outline,
        phases: outline.phases.map((row) =>
          row.key === "finish"
            ? { ...row, expenseIds: ["EXP-BBBB", "EXP-CCCC"] }
            : row,
        ),
      }),
      projectReportEstimate.parse(
        estimateOf([
          line("plumbing", 1000, "rough", 350),
          line("electrical", 600, "finish"),
        ]),
      ),
    ).phases;
    expect(rough).toMatchObject({
      net: 1240,
      services: 900,
      materials: 300,
      tools: 40,
      handsOff: { low: 500, likely: 1000, high: 2000 },
      handsOffMaterials: 350,
      vendors: [
        {
          name: "Synthetic Plumbing",
          services: 900,
          materials: 300,
          net: 1200,
        },
        { id: null, tools: 40, net: 40 },
      ],
    });
    // Claimed by id across trades; the appliance counts on both sides.
    expect(finish).toMatchObject({
      net: 525,
      handsOff: { low: 800, likely: 1100, high: 1700 },
      handsOffMaterials: null,
    });
  });

  it("prices a trade with no recorded spend", () => {
    expect(report.trades.find((row) => row.trade === "drywall")).toMatchObject({
      net: 0,
      handsOff: { likely: 400 },
    });
  });

  it("is empty, not broken, for a project with no expenses", () => {
    expect(foldProjectReport([], null, null)).toMatchObject({
      net: 0,
      months: [],
      trades: [],
      comparison: null,
    });
  });

  it("spans a year boundary without skipping months", () => {
    expect(monthSpan("2029-11", "2030-02")).toEqual([
      "2029-11",
      "2029-12",
      "2030-01",
      "2030-02",
    ]);
  });
});

describe("estimate input", () => {
  it("refuses appliances, unordered ranges, unlisted and unsafe sources", () => {
    const refused = [
      line("appliances", 10),
      { ...line("plumbing", 10), low: 20 },
      { ...line("plumbing", 10), sourceKeys: ["missing"] },
    ];
    for (const row of refused)
      expect(projectReportEstimate.safeParse(estimateOf([row])).success).toBe(
        false,
      );
    expect(
      projectReportEstimate.safeParse({
        ...estimateOf([line("plumbing", 10)]),
        sources: [{ key: "a", label: "A", url: "javascript:alert(1)" }],
      }).success,
    ).toBe(false);
  });
});

it("refuses a phase on a day that does not exist", () => {
  const phase = {
    key: "rough-in",
    name: "Rough-in",
    startDate: "2025-04-01",
    endDate: "2026-01-01",
    trades: ["plumbing"],
    workedBy: "self",
    description: "Synthetic phase",
  };
  expect(projectReportPhase.safeParse(phase).success).toBe(true);
  expect(
    projectReportPhase.safeParse({ ...phase, startDate: "2025-14-01" }).success,
  ).toBe(false);
});
