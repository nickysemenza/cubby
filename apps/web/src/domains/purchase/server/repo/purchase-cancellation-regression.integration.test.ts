import {
  expenseShortcode,
  purchaseShortcode,
} from "@cubby/schemas/identifiers";
import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { updateExpense } from "~/domains/expense/server/repo/crud";
import { insertFieldsFixture as insert } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import { expense, purchase } from "~/server/db/schema";
import { listAuditLog } from "~/server/generic/audit-log/operations/audit-log.server";

import {
  linkExpensesToPurchase,
  updatePurchase,
  updatePurchases,
} from "./purchase";

describe("Purchase cancellation integrity", () => {
  const ctx = withTestDb();

  it("keeps accepted offset pairs and restores FX status through undo", async () => {
    const vendor = await insert(ctx.db, "vendor", {
      name: "Synthetic foreign vendor",
    });
    const order = await insert(ctx.db, "purchase", {
      vendorId: vendor.id,
      date: "2026-01-01",
      statedTotal: 2_000n,
      sourceCurrency: "EUR",
      sourceStatedTotalMinor: 1_800,
      fxStatus: "estimated",
      fxRate: 1.111,
      fxRateDate: "2026-01-01",
    });
    const target = await insert(ctx.db, "purchase", { vendorId: vendor.id });
    const original = await insert(ctx.db, "expense", {
      purchaseId: order.id,
      date: "2026-01-01",
      name: "Synthetic item",
      costType: "materials",
      cost: 2_000n,
    });
    const reversal = await insert(ctx.db, "expense", {
      purchaseId: order.id,
      date: "2026-01-02",
      name: "Synthetic offset",
      costType: "materials",
      cost: -2_000n,
      offsetsExpenseId: original.id,
    });
    const id = purchaseShortcode.parse(order.shortcode);
    const cancel = {
      lifecycleDisposition: "cancelled",
      statedTotal: 0,
    } as const;
    await expect(
      updatePurchase(
        ctx.db,
        id,
        { ...cancel, fxStatus: "manual", fxRate: 2 },
        ctx.actor,
      ),
    ).rejects.toThrow(/separately from cancellation/);
    await updatePurchase(ctx.db, id, cancel, ctx.actor);

    const readOrder = async () =>
      (
        await getDb(ctx.db)
          .select()
          .from(purchase)
          .where(eq(purchase.id, order.id))
      )[0];
    expect(await readOrder()).toMatchObject({
      lifecycleDisposition: "cancelled",
      statedTotal: 0n,
      fxStatus: "manual",
      fxRate: 1.111,
    });
    await expect(
      updatePurchase(ctx.db, id, { statedTotal: null }, ctx.actor),
    ).rejects.toThrow(/zero stated total/);
    await expect(
      updatePurchases(ctx.db, [{ id, data: { statedTotal: 5 } }], ctx.actor),
    ).rejects.toThrow(/zero stated total/);
    await expect(
      linkExpensesToPurchase(
        ctx.db,
        {
          purchaseId: purchaseShortcode.parse(target.shortcode),
          expenseIds: [expenseShortcode.parse(reversal.shortcode)],
        },
        ctx.actor,
      ),
    ).rejects.toThrow(/Undo the cancellation/);

    await expect(
      updateExpense(
        ctx.db,
        expenseShortcode.parse(original.shortcode),
        {
          purchaseId: purchaseShortcode.parse(target.shortcode),
        },
        ctx.actor,
      ),
    ).rejects.toThrow(/Undo the cancellation/);

    const { entries } = await listAuditLog(ctx.db, {
      entityKind: "purchase",
      entityId: id,
      limit: 20,
    });
    const entry = entries.find((row) => row.changes?.manualCancellation);
    expect(entry?.changes?.manualCancellation?.to).toMatchObject({
      pairs: [],
      previousFxStatus: "estimated",
    });
    const undo = () =>
      updatePurchase(
        ctx.db,
        id,
        { undoCancellation: entry!.entryKey },
        ctx.actor,
      );
    await undo();
    expect(await readOrder()).toMatchObject({
      lifecycleDisposition: "active",
      statedTotal: 2_000n,
      fxStatus: "estimated",
      fxRate: 1.111,
    });
    const [line] = await getDb(ctx.db)
      .select()
      .from(expense)
      .where(eq(expense.id, reversal.id));
    expect(line).toMatchObject({
      purchaseId: order.id,
      offsetsExpenseId: original.id,
    });
    await expect(undo()).rejects.toThrow(/no longer current/);
  });
});
