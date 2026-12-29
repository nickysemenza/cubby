import { fromPartial } from "@total-typescript/shoehorn";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { Database } from "~/server/db";
import type { sourceOrderObservation } from "~/server/db/schema";

import { settleOrderEvidence } from "./settle-order-evidence";

type SettlementDependencies = NonNullable<
  Parameters<typeof settleOrderEvidence>[3]
>;
const reconcile = vi.fn<SettlementDependencies["reconcilePurchaseOrder"]>();
const requestEnrichment = vi.fn<
  SettlementDependencies["requestOrderLineEnrichment"]
>(async () => ({
  requestedCovers: [],
  conflicts: [],
}));
const dependencies: SettlementDependencies = {
  withMoneyLock: (db, run) => run(db),
  reconcilePurchaseOrder: reconcile,
  requestOrderLineEnrichment: requestEnrichment,
};

describe("settleOrderEvidence", () => {
  const db = fromPartial<Database>({});
  const order = fromPartial<typeof sourceOrderObservation.$inferSelect>({
    id: "synthetic-order",
    vendorId: "synthetic-vendor",
    purchaseId: null,
    extraction: { status: "ready", candidate: { orderId: "SYNTH-123" } },
  });

  beforeEach(() => vi.clearAllMocks());

  it("reports a review hold found during reconciliation and leaves enrichment pending", async () => {
    reconcile.mockResolvedValueOnce({
      kind: "noop",
      reason: "browser_review_hold",
    });
    expect(
      await settleOrderEvidence(db, [order], undefined, dependencies),
    ).toMatchObject([{ status: "waiting", error: "browser_review_hold" }]);
    expect(requestEnrichment).not.toHaveBeenCalled();
  });

  it("waits for a shipment invoice's compatible order, then permits enrichment after linking", async () => {
    reconcile
      .mockResolvedValueOnce({
        kind: "noop",
        reason: "awaiting_shipment_invoice_order",
      })
      .mockResolvedValueOnce({
        kind: "noop",
        reason: "shipment_invoice_linked",
        purchaseId: "synthetic-purchase",
      });

    expect(
      await settleOrderEvidence(db, [order], undefined, dependencies),
    ).toMatchObject([
      {
        status: "waiting",
        purchaseId: null,
        gaps: [
          {
            kind: "evidence",
            cause: "purchaseEvent.order.awaiting_shipment_invoice_order",
          },
        ],
      },
    ]);
    expect(requestEnrichment).not.toHaveBeenCalled();
    expect(
      await settleOrderEvidence(db, [order], undefined, dependencies),
    ).toMatchObject([
      { status: "settled", purchaseId: "synthetic-purchase", gaps: [] },
    ]);
    expect(requestEnrichment).toHaveBeenCalledOnce();
  });
});
