import { createRepoEntity } from "tooling/factories/repo";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it, vi } from "vite-plus/test";

import { createPurchaseEventRecord } from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import { sourceOrderObservation } from "~/server/db/schema";

import { convergeFinancialEvidence } from "./financial-convergence";
import * as orderEvidence from "./settle-order-evidence";

describe("convergence candidate window", () => {
  const ctx = withTestDb();

  it("passes directly funded evidence through a full window of speculative matches", async () => {
    const vendor = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic market",
    });
    const account = await createRepoEntity(ctx, "financialAccount", {
      name: "Synthetic card",
      identity: { kind: "credit_card", network: "visa" },
    });
    const charge = await createRepoEntity(ctx, "financialTransaction", {
      accountId: account.output.id,
      amount: 42,
      kind: "purchase",
      status: "posted",
      postedDate: "2026-03-10",
    });
    const purchase = await createPurchaseEventRecord(
      ctx.db,
      "purchase",
      {
        vendorId: vendor.id,
        date: "2026-03-10",
        defaultTrade: "other",
      },
      ctx.actor,
    );
    await createPurchaseEventRecord(
      ctx.db,
      "FinancialTransactionAllocation",
      {
        transactionId: charge.entityId,
        purchaseId: purchase.id,
        amountMinor: 4200n,
        confirmsMerchant: false,
      },
      ctx.actor,
    );

    const candidate = (
      index: number,
    ): typeof sourceOrderObservation.$inferInsert => ({
      orderKey: `synthetic-order-${index}`,
      sourceExternalKey: `synthetic-source-${index}`,
      sourceKind: "vendor_export",
      vendorId: vendor.id,
      checksum: String(index).padStart(64, "0"),
      contentFingerprint: String(index).padStart(64, "0"),
      extraction: {
        status: "ready",
        candidate: {
          orderId: null,
          merchant: vendor.name,
          currency: "USD",
          orderedAt: "2026-03-10",
          printedGrandTotal: 42,
          lines: [],
          payments: [],
        },
      },
      productBindings: [],
      createdAt: new Date("2026-03-10T00:00:00Z"),
    });
    await getDb(ctx.db)
      .insert(sourceOrderObservation)
      .values(Array.from({ length: 50 }, (_value, index) => candidate(index)));
    const [funded] = await getDb(ctx.db)
      .insert(sourceOrderObservation)
      .values({
        ...candidate(50),
        purchaseId: purchase.id,
        createdAt: new Date("2026-03-11T00:00:00Z"),
      })
      .returning({ id: sourceOrderObservation.id });
    const settle = vi
      .spyOn(orderEvidence, "settleOrderEvidence")
      .mockResolvedValue([]);
    try {
      await convergeFinancialEvidence(
        ctx.db,
        { transactionId: charge.output.id },
        ctx.actor,
      );
      const observed = settle.mock.calls[0]?.[1];
      expect(observed).toHaveLength(50);
      expect(observed?.[0]?.id).toBe(funded!.id);
    } finally {
      settle.mockRestore();
    }
  });
});
