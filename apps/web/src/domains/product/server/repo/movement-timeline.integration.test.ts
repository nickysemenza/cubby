import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { createExpense } from "~/domains/expense/server/repo/crud";
import { createPurchaseEventRecord } from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import { updatePurchase } from "~/domains/purchase/server/repo/purchase";
import { attachPurchaseProducts } from "~/domains/purchase/server/repo/purchase-products";
import { findOrCreateVendor } from "~/domains/vendor/server/repo/vendor";
import {
  createProductFixture,
  makeExpenseInput,
  makeProductInput,
} from "~/server/testing/repo.fixtures";

import { getProductMovementTimeline } from "./movement-timeline";

describe("Product movement cohort", () => {
  const ctx = withTestDb();

  it("excludes cancelled expenses while keeping live Purchase links", async () => {
    const vendorId = await findOrCreateVendor(
      ctx.db,
      "Synthetic movement vendor",
    );
    const cancelledDate = "2026-03-01";
    const cancelled = await createPurchaseEventRecord(ctx.db, "purchase", {
      vendorId,
      date: cancelledDate,
      statedTotal: 3000n,
    });
    const createProduct = (name: string) =>
      createProductFixture(ctx.db, makeProductInput({ name }), ctx.actor);
    const cancelledOnly = await createProduct("Cancelled only");
    const linked = await createProduct("Cancelled with link");
    const mover = await createProduct("Actual movement");
    const addLine = (item: typeof mover, cost: number) =>
      createExpense(
        ctx.db,
        makeExpenseInput({
          name: item.id,
          date: cancelledDate,
          productId: item.id,
          cost,
          productQuantity: Math.sign(cost),
          purchaseId: cancelled.shortcode,
        }),
        ctx.actor,
      );
    const cancellationOffsets = [];
    for (const item of [cancelledOnly, linked]) {
      const original = await addLine(item, 15);
      const reversal = await addLine(item, -15);
      cancellationOffsets.push({
        originalId: original.output.id,
        reversalId: reversal.output.id,
      });
    }
    await updatePurchase(
      ctx.db,
      cancelled.shortcode,
      {
        statedTotal: 0,
        lifecycleDisposition: "cancelled",
        cancellationOffsets,
      },
      ctx.actor,
    );
    await attachPurchaseProducts(
      ctx.db,
      cancelled.id,
      [linked.entityId],
      ctx.actor,
    );
    await createExpense(
      ctx.db,
      makeExpenseInput({
        name: "Older acquisition",
        date: "2026-02-01",
        productId: mover.id,
        cost: 10,
        productQuantity: 1,
      }),
      ctx.actor,
    );
    const timeline = (pageIndex: number) =>
      getProductMovementTimeline(ctx.db, {
        filters: {},
        ids: [cancelledOnly.id, linked.id, mover.id],
        order: "desc",
        pagination: { pageIndex, pageSize: 1 },
      });

    const first = await timeline(0);
    expect(first.meta.totalCount).toBe(2);
    expect(first.products.map((item) => item.id)).toEqual([linked.id]);
    expect(first.groups[0]?.movements).toMatchObject([
      { productId: linked.id, kind: "linked", provenanceOnly: true },
    ]);
    const second = await timeline(1);
    expect(second.products.map((item) => item.id)).toEqual([mover.id]);
    expect(second.groups[0]?.movements).toMatchObject([
      { productId: mover.id, kind: "acquired" },
    ]);
  });
});
