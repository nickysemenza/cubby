/** Synthetic bookings: one foreign order booked from its EUR invoice and
 * again from the settled USD card charge. */
import { fromPartial } from "@total-typescript/shoehorn";
import { describe, expect, it } from "vite-plus/test";

import { planFold } from "~/domains/purchase/server/repo/booking-fold";

type Booking = Parameters<typeof planFold>[0];
type Line = Booking["lines"][number];

const line = (id: string, cost: bigint | null): Line =>
  fromPartial<Line>({
    id,
    shortcode: `EXP-${id}`,
    name: `Item ${id}`,
    cost,
    costType: "materials",
    lineKind: "principal",
    lineBasis: "item_line",
    economicRole: "vendor",
    future: false,
    productId: null,
    productQuantity: null,
    projectId: null,
    trade: null,
    spendingCategoryId: null,
    bookingTransactionCode: null,
    notes: null,
    url: null,
    fallback: { projectId: null, trade: null, spendingCategoryId: null },
    shares: [],
    decisions: [],
    retirementBlockers: [],
  });

const booking = (
  overrides: Partial<Omit<Booking, "id">> & { id?: string },
): Booking =>
  fromPartial<Booking>({
    id: "purchase-a",
    shortcode: "PUR-AAAA",
    statedTotal: null,
    itemizationExpectation: null,
    spendingCategoryId: null,
    purchaserOverrideId: null,
    defaultProjectId: null,
    defaultTrade: null,
    date: "2026-05-02",
    sourceCurrency: null,
    sourceStatedTotalMinor: null,
    fxStatus: null,
    fxRate: null,
    fxRateDate: null,
    pointsAccountId: null,
    pointsUsed: null,
    lifecycleDisposition: "active",
    lines: [],
    allocations: [],
    hasDrift: false,
    dates: ["2026-05-02"],
    parties: [],
    ...overrides,
  });

/** The settled USD charge: $655.18, allocated to its bank transaction. */
const settled = booking({
  id: "purchase-usd",
  shortcode: "PUR-USD1",
  statedTotal: 65_518n,
  allocations: [{ transactionId: "FTX-0001", amountMinor: 65_518n }],
});

/** The €563.50 invoice, estimated at $648.03 from a reference rate. */
const estimated = booking({
  id: "purchase-eur",
  shortcode: "PUR-EUR1",
  statedTotal: 64_803n,
  sourceCurrency: "EUR",
  sourceStatedTotalMinor: 56_350,
  fxStatus: "estimated",
  fxRate: 1.15,
  fxRateDate: "2026-05-01",
  lines: [line("a", 46_000n), line("b", 18_803n)],
});

describe("planFold across an FX spread", () => {
  it("folds an estimated EUR invoice into the settled USD charge", () => {
    const fold = planFold(settled, estimated);
    if (fold.rule === "c") throw new Error(fold.reasons.join("\n"));
    expect(fold.rule).toBe("a");
    expect(fold.after.statedTotal).toBe(65_518n);
    expect(fold.after).toMatchObject({
      sourceCurrency: "EUR",
      sourceStatedTotalMinor: 56_350,
      fxStatus: "estimated",
      fxRate: 1.15,
      fxRateDate: "2026-05-01",
    });
    expect(fold.after.allocations).toEqual([
      { transactionId: "FTX-0001", amountMinor: 65_518n },
    ]);
  });

  it("keeps the settled USD total when the foreign side survives", () => {
    const fold = planFold(estimated, settled);
    if (fold.rule === "c") throw new Error(fold.reasons.join("\n"));
    expect(fold.after.statedTotal).toBe(65_518n);
    expect(fold.after.sourceCurrency).toBe("EUR");
  });

  it("folds an unpriced foreign stub with no USD total", () => {
    const stub = booking({
      ...estimated,
      statedTotal: null,
      fxStatus: null,
      fxRate: null,
    });
    const fold = planFold(settled, stub);
    expect(fold.rule).toBe("a");
  });

  it("folds a 1-line unpriced or estimated EUR invoice into a 1-line settled USD purchase", () => {
    const settledOne = booking({
      ...settled,
      lines: [line("u1", 65_518n)],
    });
    const eurOne = booking({
      ...estimated,
      lines: [line("e1", null)],
    });
    const fold = planFold(settledOne, eurOne);
    if (fold.rule === "c") throw new Error(fold.reasons.join("\n"));
    expect(fold.rule).toBe("b");
    expect(fold.after.statedTotal).toBe(65_518n);
    expect(fold.after.sourceCurrency).toBe("EUR");
  });

  it("refuses an estimate outside the FX band", () => {
    const fold = planFold(settled, { ...estimated, statedTotal: 80_000n });
    expect(fold.rule).toBe("c");
    if (fold.rule !== "c") return;
    expect(fold.reasons).toContain(
      "The Purchases have different stated totals.",
    );
  });

  it("keeps the strict stated-total check for domestic USD merges", () => {
    const other = booking({
      id: "purchase-usd-2",
      shortcode: "PUR-USD2",
      statedTotal: 65_500n,
    });
    const fold = planFold(settled, other);
    expect(fold.rule).toBe("c");
  });

  it("refuses two different source currencies", () => {
    const fold = planFold(
      estimated,
      booking({
        ...estimated,
        id: "purchase-gbp",
        shortcode: "PUR-GBP1",
        sourceCurrency: "GBP",
        lines: [],
      }),
    );
    expect(fold.rule).toBe("c");
  });
});

describe("planFold lump and default carry", () => {
  it("folds a lump with project/trade defaults into itemized lines without double-counting", () => {
    const itemized = booking({
      id: "purchase-itemized",
      shortcode: "PUR-ITEM",
      statedTotal: 30_000n,
      defaultProjectId: null,
      defaultTrade: "millwork",
      lines: [
        line("i1", 20_000n),
        line("i2", 5_000n),
        { ...line("ship", 5_000n), lineKind: "shipping" },
      ],
    });
    const lump = booking({
      id: "purchase-lump",
      shortcode: "PUR-LUMP",
      statedTotal: 30_000n,
      defaultProjectId: "project-1" as Booking["defaultProjectId"],
      defaultTrade: "millwork",
      allocations: [{ transactionId: "FTX-0001", amountMinor: 30_000n }],
      lines: [
        {
          ...line("l1", 30_000n),
          projectId: "project-1" as Line["projectId"],
          trade: "millwork",
          fallback: {
            projectId: "project-1" as Line["projectId"],
            trade: "millwork",
            spendingCategoryId: null,
          },
        },
      ],
    });

    const fold = planFold(itemized, lump);
    if (fold.rule === "c") throw new Error(fold.reasons.join("\n"));
    expect(fold.rule).toBe("b");
    expect(fold.carriedDefaults).toEqual({
      defaultProjectId: "project-1",
    });
    expect(fold.after.defaultProjectId).toBe("project-1");
    expect(fold.after.lines).toHaveLength(3);
    expect(
      fold.carries.map((carry) => ({
        to: carry.to.shortcode,
        projectId: carry.values.projectId ?? null,
      })),
    ).toEqual([
      { to: "EXP-i1", projectId: "project-1" },
      { to: "EXP-i2", projectId: "project-1" },
      { to: "EXP-ship", projectId: null },
    ]);
  });

  it("prefers an unallocated 1-line item_line over a settled 1-line allocation lump", () => {
    const itemizedOne = booking({
      id: "purchase-one",
      shortcode: "PUR-ONE1",
      statedTotal: 12_000n,
      lines: [line("item1", 12_000n)],
    });
    const bankLump = booking({
      id: "purchase-bank",
      shortcode: "PUR-BNK1",
      statedTotal: 12_000n,
      allocations: [{ transactionId: "FTX-0002", amountMinor: 12_000n }],
      lines: [{ ...line("alloc1", 12_000n), lineBasis: "allocation" }],
    });

    const fold = planFold(itemizedOne, bankLump);
    if (fold.rule === "c") throw new Error(fold.reasons.join("\n"));
    expect(fold.rule).toBe("b");
    expect(fold.after.lines.map((row) => row.shortcode)).toEqual(["EXP-item1"]);
    expect(fold.carries.map((carry) => carry.from.shortcode)).toEqual([
      "EXP-alloc1",
    ]);
  });

  it("refuses equal points on both sides and carries points when only one side has them", () => {
    const points = {
      pointsAccountId: "program-1" as Booking["pointsAccountId"],
      pointsUsed: 5_000,
    };
    const left = booking({
      id: "purchase-left",
      shortcode: "PUR-LEFT",
      ...points,
    });
    const right = booking({
      id: "purchase-right",
      shortcode: "PUR-RGHT",
      ...points,
    });
    const refused = planFold(left, right);
    expect(refused).toMatchObject({
      rule: "c",
      reasons: [expect.stringMatching(/clear the points on one/iu)],
    });

    const carried = planFold(
      booking({ id: "purchase-empty", shortcode: "PUR-EMPT" }),
      right,
    );
    if (carried.rule === "c") throw new Error(carried.reasons.join("\n"));
    expect(carried.after).toMatchObject(points);
  });
});
