import type { ProductId } from "@cubby/schemas/identifiers";
import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import {
  createExpense,
  readExpense,
  updateExpense,
  updateExpenses,
} from "~/domains/expense/server/repo/crud";
import { validateLiveEffectiveTrades } from "~/domains/expense/server/repo/inheritance-validation";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import { expense, product } from "~/server/db/schema";
import {
  createInventoryFixture,
  createLocationFixture,
  makeExpenseInput,
  makeLocationInput,
} from "~/server/testing/repo.fixtures";

import { discardFromInventoryEntries, discardProductUnits } from "./discard";

describe("trade-free Product discards", () => {
  const ctx = withTestDb();
  const item = () =>
    insertFieldsFixture(ctx.db, "product", { name: "Synthetic wool jacket" });
  const shelf = async (productId: ProductId, name: string) => {
    const location = await createLocationFixture(
      ctx.db,
      makeLocationInput({ name }),
      ctx.actor,
    );
    return createInventoryFixture(
      ctx.db,
      {
        productId,
        locationId: location.entityId,
        amount: { value: 2, unit: "each" },
      },
      ctx.actor,
    );
  };
  const date = "2026-06-03";

  it("empties the entry when more is discarded than the shelf holds", async () => {
    const jacket = await item();
    const entry = await shelf(jacket.id, "Synthetic hall closet");
    const result = await discardProductUnits(
      ctx.db,
      {
        productId: jacket.id,
        inventoryEntryId: entry.entityId,
        adjustInventory: true,
        quantity: 3,
        reason: "Donated",
        date,
      },
      ctx.actor,
    );
    expect(result).toMatchObject({
      storedQuantity: -3,
      inventory: { removed: true },
    });
    const [line] = await getDb(ctx.db)
      .select()
      .from(expense)
      .where(eq(expense.id, result.expenseId));
    expect(line).toMatchObject({
      lineKind: "principal",
      cost: 0n,
      costType: "tools",
      productId: jacket.id,
      productQuantity: -3,
      projectId: null,
      purchaseId: null,
      trade: null,
      future: false,
      notes: "Donated",
      date,
    });
    const [record] = await getDb(ctx.db)
      .select()
      .from(product)
      .where(eq(product.id, jacket.id));
    expect(record?.deletedAt).toBeNull();
  });

  it("records a dated trade-free line for each bulk discard and refuses excess quantities", async () => {
    const jacket = await item();
    const first = await shelf(jacket.id, "Synthetic closet A");
    const second = await shelf(jacket.id, "Synthetic closet B");
    const discard = (quantity: number) =>
      discardFromInventoryEntries(
        ctx.db,
        {
          date,
          reason: "Donated",
          items: [
            { inventoryEntryId: first.entityId, quantity: 2 },
            { inventoryEntryId: second.entityId, quantity },
          ],
        },
        ctx.actor,
      );
    await expect(discard(3)).rejects.toThrow(/it holds 2/);
    expect(
      await getDb(ctx.db)
        .select()
        .from(expense)
        .where(eq(expense.productId, jacket.id)),
    ).toEqual([]);
    const { items } = await discard(0.5);
    expect(items.map(({ inventory }) => inventory)).toMatchObject([
      { removed: true, remainingValue: null },
      { removed: false, remainingValue: 1.5 },
    ]);
    const rows = await getDb(ctx.db)
      .select()
      .from(expense)
      .where(eq(expense.productId, jacket.id))
      .orderBy(expense.productQuantity);
    expect(rows).toMatchObject([
      { trade: null, cost: 0n, costType: "tools", productQuantity: -2, date },
      { trade: null, cost: 0n, costType: "tools", productQuantity: -0.5, date },
    ]);
    await validateLiveEffectiveTrades(ctx.db, {
      kind: "product",
      ids: [jacket.id],
    });
  });

  it("requires trades for other principal lines in both write and inherited validation", async () => {
    const jacket = await item();
    const vendor = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic store",
    });
    const purchase = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: vendor.id,
      date,
    });
    const project = await insertFieldsFixture(ctx.db, "project", {
      name: "Synthetic project",
    });
    const cases = [
      { name: "Unknown cost", cost: null, storedCost: null },
      { name: "Unknown quantity", productQuantity: null },
      { name: "Free acquisition", productQuantity: 1 },
      { name: "Refund", cost: -5, storedCost: -500n },
      { name: "Planned exit", future: true },
      {
        name: "Purchased item exit",
        purchaseId: purchase.shortcode,
        storedPurchaseId: purchase.id,
      },
      {
        name: "Project item exit",
        projectId: project.shortcode,
        storedProjectId: project.id,
      },
    ];
    const failures = [];
    for (const {
      storedCost,
      storedPurchaseId,
      storedProjectId,
      ...data
    } of cases) {
      await expect(
        createExpense(
          ctx.db,
          makeExpenseInput({
            cost: 0,
            date,
            productId: jacket.shortcode,
            productQuantity: -1,
            trade: null,
            ...data,
          }),
          ctx.actor,
        ),
      ).rejects.toThrow(/requires a trade/);
      const row = await insertFieldsFixture(ctx.db, "expense", {
        name: data.name,
        lineKind: "principal",
        date,
        cost: storedCost === undefined ? 0n : storedCost,
        costType: "tools",
        future: data.future ?? false,
        productId: jacket.id,
        productQuantity:
          data.productQuantity === undefined ? -1 : data.productQuantity,
        purchaseId: storedPurchaseId ?? null,
        projectId: storedProjectId ?? null,
        trade: null,
      });
      failures.push(
        expect.objectContaining({ byTargetId: { [row.shortcode]: 1 } }),
      );
    }
    await createExpense(
      ctx.db,
      makeExpenseInput({
        name: "Completed exit",
        cost: 0,
        date,
        productId: jacket.shortcode,
        productQuantity: -1,
        trade: null,
      }),
      ctx.actor,
    );
    await expect(
      validateLiveEffectiveTrades(ctx.db, {
        kind: "product",
        ids: [jacket.id],
      }),
    ).rejects.toMatchObject({
      blockers: expect.arrayContaining(failures),
    });
  });

  it("validates the resulting cost, quantity, and timing in single and bulk edits", async () => {
    const jacket = await item();
    const addLine = (name: string) =>
      createExpense(
        ctx.db,
        makeExpenseInput({
          name,
          cost: 0,
          date,
          productId: jacket.shortcode,
          productQuantity: -1,
          trade: null,
        }),
        ctx.actor,
      );
    const { output: first } = await addLine("First exit");
    const { output: second } = await addLine("Second exit");
    await expect(
      updateExpense(ctx.db, first.id, { future: true }, ctx.actor),
    ).rejects.toThrow(/requires a trade/);
    await expect(
      updateExpense(ctx.db, first.id, { productQuantity: null }, ctx.actor),
    ).rejects.toThrow(/requires a trade/);
    await expect(
      updateExpenses(
        ctx.db,
        [
          { id: first.id, data: { notes: "Synthetic correction" } },
          { id: second.id, data: { cost: null } },
        ],
        ctx.actor,
      ),
    ).rejects.toThrow(/requires a trade/);
    expect(await readExpense(ctx.db, first.id)).toMatchObject({
      notes: null,
      future: false,
      productQuantity: -1,
    });
    await updateExpenses(
      ctx.db,
      [
        { id: first.id, data: { notes: "Dated correction" } },
        { id: second.id, data: { productQuantity: -0.5 } },
      ],
      ctx.actor,
    );
    expect(await readExpense(ctx.db, first.id)).toMatchObject({
      notes: "Dated correction",
      trade: null,
      date,
    });
    expect(await readExpense(ctx.db, second.id)).toMatchObject({
      productQuantity: -0.5,
      trade: null,
      date,
    });
  });
});
