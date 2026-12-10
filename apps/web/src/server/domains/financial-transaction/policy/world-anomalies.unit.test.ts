import { describe, expect, it } from "vitest";

import {
  detectWorldAnomalies,
  evaluateMissingFactMateriality,
} from "./world-anomalies";

const charge = (
  overrides: Partial<Parameters<typeof detectWorldAnomalies>[0]> = {},
): Parameters<typeof detectWorldAnomalies>[0] => ({
  kind: "purchase",
  amountMinor: -4_200n,
  proofTier: "proven",
  merchant: "Maple Lane Cafe",
  priorMerchantTxCount: 12,
  hasReceiptWithin3Days: false,
  sameSnapshotSameDayIdenticalCount: 1,
  distinctOrderCountWithin3Days: 0,
  trailingMedianAmountMinor: null,
  trailingSeriesCount: 0,
  ...overrides,
});

const kinds = (input: Parameters<typeof detectWorldAnomalies>[0]) =>
  detectWorldAnomalies(input).map((finding) => finding.kind);

describe("detectWorldAnomalies", () => {
  it("is quiet for an ordinary charge", () => {
    expect(detectWorldAnomalies(charge())).toEqual([]);
  });

  it("flags a new merchant's first $100+ charge without a receipt", () => {
    const first = charge({ amountMinor: -10_000n, priorMerchantTxCount: 0 });
    expect(kinds(first)).toEqual(["unrecognized_new_merchant"]);
    expect(kinds({ ...first, hasReceiptWithin3Days: true })).toEqual([]);
    expect(kinds({ ...first, amountMinor: -9_999n })).toEqual([]);
    expect(kinds({ ...first, merchant: " " })).toEqual([]);
    expect(kinds({ ...first, kind: "account_transfer" })).toEqual([]);
  });

  it("flags identical same-day charges that orders do not explain, but not taps", () => {
    const doubled = charge({
      amountMinor: -6_500n,
      sameSnapshotSameDayIdenticalCount: 2,
      distinctOrderCountWithin3Days: 1,
    });
    expect(kinds(doubled)).toEqual(["merchant_double_bill"]);
    expect(kinds({ ...doubled, distinctOrderCountWithin3Days: 2 })).toEqual([]);
    expect(
      kinds({
        ...doubled,
        merchant: "MTA",
        amountMinor: -290n,
        sameSnapshotSameDayIdenticalCount: 4,
      }),
    ).toEqual([]);
  });

  it("flags a recurring charge 25% and $25 above its trailing median", () => {
    const series = charge({
      trailingMedianAmountMinor: 10_000n,
      trailingSeriesCount: 3,
    });
    expect(kinds({ ...series, amountMinor: -12_500n })).toEqual([
      "recurring_price_jump",
    ]);
    // 24% up, $24 up, or too short a series: quiet.
    expect(kinds({ ...series, amountMinor: -12_400n })).toEqual([]);
    expect(
      kinds({
        ...series,
        trailingMedianAmountMinor: 2_000n,
        amountMinor: -4_000n,
      }),
    ).toEqual([]);
    expect(
      kinds({ ...series, trailingSeriesCount: 2, amountMinor: -20_000n }),
    ).toEqual([]);
  });

  it("flags a $500+ charge booked on a best guess, of any kind", () => {
    const guess = charge({
      kind: "p2p_payment",
      proofTier: "assumed",
      amountMinor: 50_000n,
    });
    expect(kinds(guess)).toEqual(["large_assumed_charge"]);
    expect(kinds({ ...guess, proofTier: "inferred" })).toEqual([]);
    expect(kinds({ ...guess, amountMinor: 49_999n })).toEqual([]);
  });

  it("reports every trigger a charge meets", () => {
    expect(
      kinds(
        charge({
          amountMinor: -60_000n,
          proofTier: "assumed",
          priorMerchantTxCount: 0,
        }),
      ),
    ).toEqual(["unrecognized_new_merchant", "large_assumed_charge"]);
  });
});

describe("evaluateMissingFactMateriality", () => {
  it("is material from $250 on one row or $500 across a cluster", () => {
    expect(
      evaluateMissingFactMateriality({
        singleRowMinor: -25_000n,
        clusterTotalMinor: -25_000n,
        rowCount: 1,
      }),
    ).toEqual({
      material: true,
      materialityMinor: 25_000n,
      suggestedDrop: null,
    });
    expect(
      evaluateMissingFactMateriality({
        singleRowMinor: -12_000n,
        clusterTotalMinor: -50_000n,
        rowCount: 4,
      }),
    ).toEqual({
      material: true,
      materialityMinor: 50_000n,
      suggestedDrop: null,
    });
    expect(
      evaluateMissingFactMateriality({
        singleRowMinor: -24_999n,
        clusterTotalMinor: -49_999n,
        rowCount: 3,
      }).material,
    ).toBe(false);
  });

  it("names the bulk export once a drop resolves five rows", () => {
    const drop = (accountOrAppName: string | null, sourceCategory?: string) =>
      evaluateMissingFactMateriality({
        singleRowMinor: -4_000n,
        clusterTotalMinor: -60_000n,
        rowCount: 7,
        accountOrAppName,
        sourceCategory,
      }).suggestedDrop;
    expect(drop("Venmo")).toBe(
      "Export your Venmo statement CSV to resolve all 7 rows with memos and counterparties.",
    );
    expect(drop("Apple Cash")).toBe(
      "Export your Apple Cash monthly statement PDF/CSV to resolve all 7 rows.",
    );
    expect(drop("Pine Checking", "check")).toBe(
      "Upload bank statement PDFs or check images to resolve all 7 check rows.",
    );
    expect(drop("Pine Checking")).toBe(
      "Upload the Pine Checking statement CSV or PDF covering these dates to resolve all 7 rows.",
    );
    expect(drop(null)).toBe(
      "Upload the statement CSV or PDF covering these dates to resolve all 7 rows.",
    );
  });
});
