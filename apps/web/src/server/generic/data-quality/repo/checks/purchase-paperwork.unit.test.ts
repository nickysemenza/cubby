import { describe, expect, it } from "vite-plus/test";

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
    const order = { ...refunded, vendorCount: 2, vendorRefundCount: 0 };
    expect(paperworkReconciles({ ...order, vendorTotal: 42.49 })).toBe(true);
    expect(paperworkReconciles({ ...order, vendorTotal: 42.48 })).toBe(false);
  });

  it("accepts a fully refunded order whose charge and refund never posted", () => {
    expect(paperworkReconciles(refunded)).toBe(true);
  });

  it("includes a domestic receipt discount in the refunded order gross", () => {
    // $50 item, -$7.50 receipt discount, and -$42.50 refund.
    expect(
      paperworkReconciles({
        ...refunded,
        vendorCount: 3,
        vendorRefundCount: 1,
      }),
    ).toBe(true);
    expect(
      paperworkReconciles({
        ...refunded,
        vendorCount: 3,
        vendorGrossTotal: 50,
      }),
    ).toBe(false);
  });

  it("rejects a duplicate domestic discount with no refund", () => {
    expect(
      paperworkReconciles({
        ...refunded,
        vendorCount: 3,
        vendorTotal: 35,
        vendorGrossTotal: 35,
        vendorRefundCount: 0,
      }),
    ).toBe(false);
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

describe("paperworkReconciles with foreign refunds", () => {
  const order: PurchasePaperworkTotals = {
    statedTotal: 110,
    vendorCount: 3,
    vendorTotal: 70.5,
    vendorGrossTotal: 114.5,
    vendorRefundCount: 1,
    vendorUnpricedCount: 0,
    vendorChargeUsdNativeFeeTotal: 4.5,
    postedChargeTotal: 114.5,
    postedRefundTotal: -44,
    sourceCurrency: "EUR",
    sourceStatedTotalMinor: 10_000,
    vendorSourceTotalMinor: 6_000,
    vendorSourceGrossTotalMinor: 10_000,
    vendorSourceCount: 2,
  };

  it("accounts for a USD-native transfer fee beside a posted refund", () => {
    expect(paperworkReconciles(order)).toBe(true);
    expect(paperworkReconciles({ ...order, postedRefundTotal: -39.5 })).toBe(
      false,
    );
  });

  it("retains a USD-native refund-side kiosk fee in the posted refund comparison", () => {
    const refund = {
      ...order,
      vendorCount: 4,
      vendorTotal: 10.5,
      vendorSourceTotalMinor: 0,
      postedRefundTotal: -104,
    };
    expect(paperworkReconciles(refund)).toBe(true);
    expect(paperworkReconciles({ ...refund, postedRefundTotal: -110 })).toBe(
      false,
    );
  });

  it("accepts a full refund of a discounted foreign receipt on paper", () => {
    // €120 item, -€20 receipt discount, and -€100 refund. Nothing posted.
    const refund = {
      ...order,
      vendorCount: 4,
      vendorTotal: 4.5,
      vendorSourceCount: 3,
      vendorSourceTotalMinor: 0,
      postedChargeTotal: 0,
      postedRefundTotal: 0,
    };
    expect(paperworkReconciles(refund)).toBe(true);
    expect(
      paperworkReconciles({ ...refund, vendorSourceGrossTotalMinor: 12_000 }),
    ).toBe(false);
  });

  it("requires posted evidence for the residual left by a refund-side foreign fee", () => {
    // €100 charge, -€100 return, €6 kiosk fee. Gross €100, net €6.
    const netRefund = {
      ...order,
      vendorCount: 4,
      vendorTotal: 11.1,
      vendorSourceCount: 3,
      vendorSourceTotalMinor: 600,
      postedRefundTotal: -103.4,
    };
    expect(paperworkReconciles(netRefund)).toBe(true);
    expect(
      paperworkReconciles({
        ...netRefund,
        postedChargeTotal: 0,
        postedRefundTotal: 0,
      }),
    ).toBe(false);
  });

  it("rejects a refund comparison with unpriced lines", () => {
    expect(paperworkReconciles({ ...order, vendorUnpricedCount: 1 })).toBe(
      false,
    );
    expect(
      paperworkReconciles({ ...order, vendorSourceUnpricedCount: 1 }),
    ).toBe(false);
  });
});
