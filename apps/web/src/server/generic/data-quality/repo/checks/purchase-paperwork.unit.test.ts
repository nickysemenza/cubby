import { describe, expect, it } from "vitest";

import {
  paperworkReconciles,
  type PurchasePaperworkTotals,
} from "./purchase-paperwork";

/** A synthetic $42.50 order whose two lines were both refunded on paper. */
const refunded: PurchasePaperworkTotals = {
  statedTotal: 42.5,
  vendorCount: 4,
  vendorUnpricedCount: 0,
  vendorTotal: 0,
  vendorGrossTotal: 42.5,
  vendorRefundCount: 2,
  postedRefundTotal: 0,
  postedChargeTotal: 0,
};

describe("paperworkReconciles", () => {
  it("matches lines within tolerance of the stated total", () => {
    expect(
      paperworkReconciles({
        ...refunded,
        vendorCount: 2,
        vendorTotal: 42.5,
        vendorRefundCount: 0,
      }),
    ).toBe(true);
  });

  it("accepts a fully refunded order whose charge and refund never posted", () => {
    expect(paperworkReconciles(refunded)).toBe(true);
  });

  it("accepts a fully refunded order whose charge and refund both posted", () => {
    // The posted refund equals the delta, so the refund branch already covers it.
    expect(
      paperworkReconciles({
        ...refunded,
        postedChargeTotal: 42.5,
        postedRefundTotal: -42.5,
      }),
    ).toBe(true);
  });

  it("flags a fully refunded order whose charge posted but refund did not", () => {
    expect(paperworkReconciles({ ...refunded, postedChargeTotal: 42.5 })).toBe(
      false,
    );
  });

  it("flags refund lines whose gross does not match the stated total", () => {
    expect(paperworkReconciles({ ...refunded, vendorGrossTotal: 30 })).toBe(
      false,
    );
  });

  it("flags a zero net with no refund line", () => {
    expect(paperworkReconciles({ ...refunded, vendorRefundCount: 0 })).toBe(
      false,
    );
  });

  it("flags a refunded order with an unpriced vendor line", () => {
    expect(paperworkReconciles({ ...refunded, vendorUnpricedCount: 1 })).toBe(
      false,
    );
  });

  it("flags lines short of the stated total with nothing posted", () => {
    expect(
      paperworkReconciles({
        ...refunded,
        vendorTotal: 12.5,
        vendorRefundCount: 1,
      }),
    ).toBe(false);
  });

  it("passes without a stated total or vendor lines", () => {
    expect(paperworkReconciles({ ...refunded, statedTotal: null })).toBe(true);
    expect(paperworkReconciles({ ...refunded, vendorCount: 0 })).toBe(true);
  });
});

describe("paperworkReconciles in a foreign source currency", () => {
  /** A synthetic €563.50 invoice: two EUR lines and a USD-native $23.33 fee. */
  const eur: PurchasePaperworkTotals = {
    statedTotal: 655.18,
    vendorCount: 3,
    vendorUnpricedCount: 0,
    vendorTotal: 655.18,
    vendorGrossTotal: 655.18,
    vendorRefundCount: 0,
    postedRefundTotal: 0,
    postedChargeTotal: 655.18,
    sourceCurrency: "EUR",
    sourceStatedTotalMinor: 56_350,
    vendorSourceTotalMinor: 56_350,
    vendorSourceGrossTotalMinor: 56_350,
    vendorSourceCount: 2,
    vendorSourceUnpricedCount: 0,
  };

  it("reconciles in EUR with a USD-native Wise fee beside the lines", () => {
    expect(paperworkReconciles(eur)).toBe(true);
    // A USD total off by the FX spread does not raise a mismatch.
    expect(paperworkReconciles({ ...eur, vendorTotal: 640 })).toBe(true);
  });

  it("flags an EUR gap the refunds do not explain", () => {
    expect(
      paperworkReconciles({ ...eur, vendorSourceTotalMinor: 56_000 }),
    ).toBe(false);
  });

  it("matches JPY exactly and flags a one-yen gap", () => {
    const jpy = {
      ...eur,
      sourceCurrency: "JPY",
      sourceStatedTotalMinor: 12_800,
      vendorSourceTotalMinor: 12_800,
    };
    expect(paperworkReconciles(jpy)).toBe(true);
    expect(
      paperworkReconciles({ ...jpy, vendorSourceTotalMinor: 12_799 }),
    ).toBe(false);
  });

  it("does not flag a foreign purchase with no source-priced lines yet", () => {
    expect(
      paperworkReconciles({
        ...eur,
        vendorSourceTotalMinor: 0,
        vendorSourceCount: 0,
      }),
    ).toBe(true);
  });
});
