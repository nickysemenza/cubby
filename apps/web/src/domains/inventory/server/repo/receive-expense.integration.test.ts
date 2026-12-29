import { inventoryReceiveExpenseInput } from "@cubby/schemas/inventory";
import { and, eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { updatePurchaseEventWhere } from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import { receiveExpenseInventoryWorkflow } from "~/domains/inventory/server/operations.server";
import { createInventoryEntry } from "~/domains/inventory/server/repo/crud";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { auditLog, expense, inventoryEntry } from "~/server/db/schema";
import {
  createLocationFixture,
  createProductFixture,
  createProductIdentityFixture,
  makeLocationInput,
  makeProductInput,
} from "~/server/testing/repo.fixtures";

// Failure modes: stale rendered totals overwrite current stock; receiving a
// unique item creates a second row; an unrelated entry is moved or topped up.
describe("atomic reviewed Expense receiving", () => {
  const ctx = withTestDb();
  async function fixture(unique = false) {
    const good = await createProductFixture(
      ctx.db,
      makeProductInput({
        name: "Receiving fixture item",
        expectedQuantity: unique ? 1 : null,
      }),
      ctx.actor,
    );
    const place = await createLocationFixture(
      ctx.db,
      makeLocationInput({ name: "Receiving fixture shelf" }),
      ctx.actor,
    );
    const otherPlace = await createLocationFixture(
      ctx.db,
      makeLocationInput({ name: "Receiving fixture other shelf" }),
      ctx.actor,
    );
    const vendor = await insertWithShortcode(ctx.db, "vendor", {
      name: "Receiving fixture merchant",
    });
    const purchase = await insertWithShortcode(ctx.db, "purchase", {
      vendorId: vendor.id,
      date: "2026-09-01",
    });
    const line = await insertWithShortcode(ctx.db, "expense", {
      lineKind: "principal",
      name: "Receiving fixture line",
      cost: 1200n,
      date: "2026-09-01",
      costType: "materials",
      purchaseId: purchase.id,
      productId: good.entityId,
    });
    return { good, place, otherPlace, line, purchase };
  }
  const receive = (input: unknown) =>
    receiveExpenseInventoryWorkflow(
      ctx.db,
      ctx.actor,
      inventoryReceiveExpenseInput.parse(input),
    );
  const rows = () =>
    getDb(ctx.db)
      .select()
      .from(inventoryEntry)
      .where(notDeleted(inventoryEntry));
  it("refuses a Product relink after review without stocking", async () => {
    const f = await fixture();
    const replacement = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Receiving fixture replacement" }),
      ctx.actor,
    );
    await updatePurchaseEventWhere(
      ctx.db,
      "expense",
      { productId: replacement.entityId },
      eq(expense.id, f.line.id),
    );
    await expect(
      receive({
        expenseId: f.line.shortcode,
        expectedProductId: f.good.id,
        locationId: f.place.id,
        action: { kind: "create", amount: { value: 1, unit: "each" } },
      }),
    ).rejects.toThrow(/Product changed/i);
    expect(await rows()).toEqual([]);
    await receive({
      expenseId: f.line.shortcode,
      expectedProductId: replacement.id,
      locationId: f.place.id,
      action: { kind: "create", amount: { value: 1, unit: "each" } },
    });
    expect((await rows())[0]?.productId).toBe(replacement.entityId);
  });

  it("creates stock only on explicit receive", async () => {
    const f = await fixture();
    const second = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Receiving fixture second item" }),
      ctx.actor,
    );
    const secondLine = await insertWithShortcode(ctx.db, "expense", {
      lineKind: "principal",
      name: "Second line",
      cost: 500n,
      date: "2026-09-01",
      costType: "materials",
      purchaseId: f.purchase.id,
      productId: second.entityId,
    });
    expect(await rows()).toHaveLength(0);
    await receive({
      expenseId: f.line.shortcode,
      expectedProductId: f.good.id,
      locationId: f.place.id,
      action: { kind: "create", amount: { value: 2, unit: "each" } },
    });
    await receive({
      expenseId: secondLine.shortcode,
      expectedProductId: second.id,
      locationId: f.place.id,
      action: { kind: "create", amount: { value: 1, unit: "each" } },
    });
    expect(
      (await rows()).map((r) => [r.productId, r.amountValue, r.amountUnit]),
    ).toEqual(
      expect.arrayContaining([
        [f.good.entityId, 2, "each"],
        [second.entityId, 1, "each"],
      ]),
    );
  });

  it("adds to the server's current count and refuses a stale reviewed unit without changing stock", async () => {
    const f = await fixture();
    const entry = await createInventoryEntry(
      ctx.db,
      {
        productId: f.good.entityId,
        locationId: f.place.entityId,
        amount: { value: 3, unit: "each" },
        ownershipMode: "explicit",
        ownerLedgerPartyId: null,
      },
      ctx.actor,
    );
    await expect(
      receive({
        expenseId: f.line.shortcode,
        expectedProductId: f.good.id,
        locationId: f.place.id,
        action: { kind: "create", amount: { value: 1, unit: "each" } },
      }),
    ).rejects.toThrow(/already stocked/);
    // The receiving page may still display 3; another explicit count is now 8.
    await getDb(ctx.db)
      .update(inventoryEntry)
      .set({ amountValue: 8 })
      .where(eq(inventoryEntry.shortcode, entry.id));
    await receive({
      expenseId: f.line.shortcode,
      expectedProductId: f.good.id,
      locationId: f.place.id,
      action: {
        kind: "add",
        entryId: entry.id,
        amount: { value: 2, unit: "each" },
      },
    });
    const [received] = await rows();
    expect(received).toMatchObject({
      amountValue: 10,
      sourceExpenseId: f.line.id,
      sourcePurchaseId: f.purchase.id,
    });
    if (!received) throw new Error("Missing received stock");
    const [audit] = await getDb(ctx.db)
      .select({ changes: auditLog.changes })
      .from(auditLog)
      .where(
        and(eq(auditLog.entityId, received.id), eq(auditLog.action, "update")),
      );
    expect(audit?.changes).toMatchObject({
      sourceExpenseId: { from: null, to: f.line.id },
      sourcePurchaseId: { from: null, to: f.purchase.id },
    });
    await getDb(ctx.db)
      .update(inventoryEntry)
      .set({ amountUnit: "kg" })
      .where(eq(inventoryEntry.shortcode, entry.id));
    await expect(
      receive({
        expenseId: f.line.shortcode,
        expectedProductId: f.good.id,
        locationId: f.place.id,
        action: {
          kind: "add",
          entryId: entry.id,
          amount: { value: 2, unit: "each" },
        },
      }),
    ).rejects.toThrow(/unit/i);
    expect((await rows())[0]).toMatchObject({
      amountValue: 10,
      amountUnit: "kg",
    });
  });

  it("does not attach an expense from a different purchase to a purchase-only stock row", async () => {
    const f = await fixture();
    const otherPurchase = await insertWithShortcode(ctx.db, "purchase", {
      vendorId: f.purchase.vendorId,
      date: "2026-09-02",
    });
    const entry = await createInventoryEntry(
      ctx.db,
      {
        productId: f.good.entityId,
        locationId: f.place.entityId,
        amount: { value: 1, unit: "each" },
        sourcePurchaseId: otherPurchase.id,
      },
      ctx.actor,
    );
    await receive({
      expenseId: f.line.shortcode,
      expectedProductId: f.good.id,
      locationId: f.place.id,
      action: {
        kind: "add",
        entryId: entry.id,
        amount: { value: 1, unit: "each" },
      },
    });
    expect((await rows())[0]).toMatchObject({
      amountValue: 2,
      sourceExpenseId: null,
      sourcePurchaseId: otherPurchase.id,
    });
  });

  it("moves a one-of-a-kind item while rejecting add/create choices that would duplicate it", async () => {
    const f = await fixture(true);
    const entry = await createInventoryEntry(
      ctx.db,
      {
        productId: f.good.entityId,
        locationId: f.place.entityId,
        amount: { value: 1, unit: "each" },
      },
      ctx.actor,
    );
    await expect(
      receive({
        expenseId: f.line.shortcode,
        expectedProductId: f.good.id,
        locationId: f.place.id,
        action: {
          kind: "add",
          entryId: entry.id,
          amount: { value: 1, unit: "each" },
        },
      }),
    ).rejects.toThrow(/one-of-a-kind/i);
    await expect(
      receive({
        expenseId: f.line.shortcode,
        expectedProductId: f.good.id,
        locationId: f.otherPlace.id,
        action: { kind: "create", amount: { value: 1, unit: "each" } },
      }),
    ).rejects.toThrow(/one-of-a-kind/i);
    await receive({
      expenseId: f.line.shortcode,
      expectedProductId: f.good.id,
      locationId: f.otherPlace.id,
      action: { kind: "move", entryId: entry.id },
    });
    expect(await rows()).toHaveLength(1);
    expect((await rows())[0]).toMatchObject({
      productId: f.good.entityId,
      locationId: f.otherPlace.entityId,
      amountValue: 1,
      amountUnit: "each",
    });
  });

  it("rejects another product's entry and a deleted Expense without touching inventory", async () => {
    const f = await fixture();
    const other = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Receiving fixture unrelated item" }),
      ctx.actor,
    );
    const entry = await createInventoryEntry(
      ctx.db,
      {
        productId: other.entityId,
        locationId: f.place.entityId,
        amount: { value: 5, unit: "each" },
      },
      ctx.actor,
    );
    const before = await rows();
    await expect(
      receive({
        expenseId: f.line.shortcode,
        expectedProductId: f.good.id,
        locationId: f.otherPlace.id,
        action: { kind: "move", entryId: entry.id },
      }),
    ).rejects.toThrow(/Expense Product/);
    await updatePurchaseEventWhere(
      ctx.db,
      "expense",
      { deletedAt: new Date() },
      and(eq(expense.id, f.line.id), notDeleted(expense)),
    );
    await expect(
      receive({
        expenseId: f.line.shortcode,
        expectedProductId: f.good.id,
        locationId: f.place.id,
        action: { kind: "create", amount: { value: 1, unit: "each" } },
      }),
    ).rejects.toThrow(/not found|deleted|does not exist/i);
    expect(await rows()).toEqual(before);
  });
  it("rejects nonpositive, unitless or ranged receive amounts before any write", async () => {
    const f = await fixture();
    for (const amount of [
      { value: 0, unit: "each" },
      { value: 1, unit: "" },
      { value: 1, unit: "each", upperValue: 2 },
    ]) {
      expect(() =>
        receive({
          expenseId: f.line.shortcode,
          expectedProductId: f.good.id,
          locationId: f.place.id,
          action: { kind: "create", amount },
        }),
      ).toThrow(/amount|unit/i);
    }
    expect(await rows()).toHaveLength(0);
  });
});
