/** Synthetic bookings: one foreign order booked from its EUR invoice and
 * again from the settled USD card charge. */
import { fromPartial } from "@total-typescript/shoehorn";
import { describe, expect, it } from "vite-plus/test";

import { planFold } from "~/server/domains/purchase/repo/booking-fold";

type Booking = Parameters<typeof planFold>[0];
type Line = Booking["lines"][number];

const line = (id: string, cost: bigint | null): Line =>
  fromPartial<Line>({
    id,
    shortcode: `EXP-${id}`,
    cost,
    lineKind: "principal",
    lineBasis: "item_line",
    economicRole: "vendor",
    future: false,
    productId: null,
    projectId: null,
    trade: null,
    spendingCategoryId: null,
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
