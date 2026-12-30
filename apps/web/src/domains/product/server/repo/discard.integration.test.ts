import { parseShortcodeFor, type ProductId } from "@cubby/schemas/identifiers";
import { eq } from "drizzle-orm";
import { raceUniqueInsert, withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import {
  createExpense,
  readExpense,
  updateExpense,
  updateExpenses,
} from "~/domains/expense/server/repo/crud";
import { validateLiveEffectiveTrades } from "~/domains/expense/server/repo/inheritance-validation";
import {
  emptyInventoryShelfCare,
  loadInventoryShelfCare,
  saveInventoryShelfCare,
} from "~/domains/inventory/server/repo/inventory-shelf-care";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { getDb, withTransactionDatabase } from "~/server/db/helpers/core";
import {
  expense,
  inventoryEntry,
  inventoryStockCare,
  inventoryTagTask,
  product,
  task,
} from "~/server/db/schema";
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
  const shelf = async (
    productId: ProductId,
    name: string,
    overrides: Partial<Parameters<typeof createInventoryFixture>[1]> = {},
  ) => {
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
        ...overrides,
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

  it.each(["other member", "shared", "unknown"] as const)(
    "protects notes and task links on %s stock from both discard routes",
    async (ownership) => {
      const material = await item();
      const member = await insertFieldsFixture(ctx.db, "ledgerParty", {
        name: "Synthetic acting owner",
        kind: "member",
        userId: ctx.actor.userId,
      });
      const other = await insertFieldsFixture(ctx.db, "ledgerParty", {
        name: "Synthetic other owner",
        kind: "member",
      });
      const entry = await shelf(material.id, "Synthetic protected shelf");
      await getDb(ctx.db)
        .update(inventoryEntry)
        .set({
          ownershipMode: ownership === "unknown" ? "inherit" : "explicit",
          ownerLedgerPartyId: ownership === "other member" ? other.id : null,
        })
        .where(eq(inventoryEntry.id, entry.entityId));
      const dueDate = "2030-01-02";
      const reminder = await insertFieldsFixture(ctx.db, "task", {
        name: "Synthetic maintenance task",
        trade: "crafts",
        assigneeId: ownership === "other member" ? other.id : member.id,
        assigneeMode: "explicit",
        dueDate,
      });
      const tag = "Needs repair";
      const care = {
        notes: "Synthetic private notes",
        groups: [{ tags: [tag], quantity: 2 }],
        reminders: [
          {
            tag,
            id: parseShortcodeFor("task", reminder.shortcode),
            dueDate,
            done: false,
          },
        ],
      };
      // Model persisted stock from before the explicit ownership requirement.
      await getDb(ctx.db).insert(inventoryStockCare).values({
        inventoryEntryId: entry.entityId,
        groups: care.groups,
        notes: care.notes,
      });
      await getDb(ctx.db).insert(inventoryTagTask).values({
        inventoryEntryId: entry.entityId,
        tag,
        taskId: reminder.id,
      });
      const input = { inventoryEntryId: entry.entityId, quantity: 2 };
      const hold = /Review the stock’s ownership before discarding/;
      await expect(
        discardProductUnits(
          ctx.db,
          {
            ...input,
            date,
            reason: null,
            productId: material.id,
          },
          ctx.actor,
        ),
      ).rejects.toThrow(hold);
      await expect(
        discardFromInventoryEntries(
          ctx.db,
          {
            date,
            reason: null,
            items: [input],
          },
          ctx.actor,
        ),
      ).rejects.toThrow(hold);
      expect(
        (await loadInventoryShelfCare(ctx.db, [entry.entityId])).get(
          entry.entityId,
        ),
      ).toEqual(care);
      const [stock] = await getDb(ctx.db)
        .select()
        .from(inventoryEntry)
        .where(eq(inventoryEntry.id, entry.entityId));
      expect(stock).toMatchObject({ amountValue: 2, deletedAt: null });
      expect(
        await getDb(ctx.db)
          .select()
          .from(expense)
          .where(eq(expense.productId, material.id)),
      ).toEqual([]);
      const [saved] = await getDb(ctx.db)
        .select()
        .from(task)
        .where(eq(task.id, reminder.id));
      expect(saved).toMatchObject({ deletedAt: null, dueDate });
    },
  );

  it("records the measured unit and refuses a unit the Expense cannot represent", async () => {
    const material = await item();
    const measured = await shelf(material.id, "Synthetic mass shelf", {
      amount: { value: 2, unit: "kg" },
    });
    const unsupported = await shelf(material.id, "Synthetic volume shelf", {
      amount: { value: 2, unit: "l" },
    });
    const discard = (inventoryEntryId: typeof measured.entityId) =>
      discardFromInventoryEntries(
        ctx.db,
        { date, reason: null, items: [{ inventoryEntryId, quantity: 0.25 }] },
        ctx.actor,
      );
    await expect(discard(unsupported.entityId)).rejects.toThrow(
      /cannot record a discarded quantity in l/,
    );
    await discard(measured.entityId);
    const lines = await getDb(ctx.db)
      .select()
      .from(expense)
      .where(eq(expense.productId, material.id));
    expect(lines).toMatchObject([
      { productQuantity: -0.25, productQuantityUnit: "kg" },
    ]);
  });

  it.each([false, true])(
    "records a ledger-only mass exit with or without a named sole shelf (%s)",
    async (named) => {
      const material = await item();
      const entry = await shelf(material.id, "Synthetic mass shelf", {
        amount: { value: 0.5, unit: "kg" },
      });
      const result = await discardProductUnits(
        ctx.db,
        {
          date,
          reason: null,
          productId: material.id,
          quantity: 0.25,
          inventoryEntryId: named ? entry.entityId : null,
          adjustInventory: false,
        },
        ctx.actor,
      );
      expect(result.inventory).toBeNull();
      const [line] = await getDb(ctx.db)
        .select()
        .from(expense)
        .where(eq(expense.id, result.expenseId));
      expect(line).toMatchObject({
        productQuantity: -0.25,
        productQuantityUnit: "kg",
      });
      const [stock] = await getDb(ctx.db)
        .select()
        .from(inventoryEntry)
        .where(eq(inventoryEntry.id, entry.entityId));
      expect(stock).toMatchObject({ amountValue: 0.5, deletedAt: null });
    },
  );

  it("requires a shelf choice for a ledger-only exit when the product uses different units", async () => {
    const material = await item();
    const measured = await shelf(material.id, "Synthetic measured shelf", {
      amount: { value: 0.5, unit: "kg" },
    });
    await shelf(material.id, "Synthetic counted shelf");
    const input = {
      date,
      reason: null,
      productId: material.id,
      quantity: 0.25,
      adjustInventory: false,
    };
    await expect(
      discardProductUnits(
        ctx.db,
        { ...input, inventoryEntryId: null },
        ctx.actor,
      ),
    ).rejects.toThrow(/stocked in different units/);
    const result = await discardProductUnits(
      ctx.db,
      {
        ...input,
        inventoryEntryId: measured.entityId,
      },
      ctx.actor,
    );
    expect(result.inventory).toBeNull();
    const lines = await getDb(ctx.db)
      .select()
      .from(expense)
      .where(eq(expense.productId, material.id));
    expect(lines).toMatchObject([
      { productQuantity: -0.25, productQuantityUnit: "kg" },
    ]);
  });

  it("stores the exact remaining measured quantity in both stock and tags after a partial discard", async () => {
    const material = await item();
    const entry = await shelf(material.id, "Synthetic mass shelf", {
      amount: { value: 0.3, unit: "kg" },
    });
    const tags = ["Keep covered"];
    await saveInventoryShelfCare(ctx.db, entry.entityId, {
      ...emptyInventoryShelfCare,
      groups: [{ tags, quantity: 0.3 }],
    });
    const { items } = await discardFromInventoryEntries(
      ctx.db,
      {
        date,
        reason: null,
        items: [{ inventoryEntryId: entry.entityId, quantity: 0.1 }],
      },
      ctx.actor,
    );
    expect(items[0]?.inventory).toMatchObject({
      removed: false,
      remainingValue: 0.2,
    });
    const [stock] = await getDb(ctx.db)
      .select({
        amountValue: inventoryEntry.amountValue,
        deletedAt: inventoryEntry.deletedAt,
      })
      .from(inventoryEntry)
      .where(eq(inventoryEntry.id, entry.entityId));
    expect(stock).toEqual({ amountValue: 0.2, deletedAt: null });
    expect(
      (await loadInventoryShelfCare(ctx.db, [entry.entityId])).get(
        entry.entityId,
      )?.groups,
    ).toEqual([{ tags, quantity: 0.2 }]);
  });

  it("protects an archived task link if a discard would remove the last piece with its tag", async () => {
    const material = await item();
    const other = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic stock owner",
      kind: "member",
    });
    await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic acting member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const entry = await shelf(material.id, "Synthetic tagged shelf");
    await getDb(ctx.db)
      .update(inventoryEntry)
      .set({ ownershipMode: "explicit", ownerLedgerPartyId: other.id })
      .where(eq(inventoryEntry.id, entry.entityId));
    const tag = "To discard";
    await saveInventoryShelfCare(ctx.db, entry.entityId, {
      ...emptyInventoryShelfCare,
      groups: [
        { tags: [tag], quantity: 1 },
        { tags: ["Needs repair"], quantity: 1 },
      ],
    });
    const archived = await insertFieldsFixture(ctx.db, "task", {
      name: "Synthetic archived stock task",
      trade: "crafts",
      deletedAt: new Date(),
    });
    await getDb(ctx.db).insert(inventoryTagTask).values({
      tag,
      taskId: archived.id,
      inventoryEntryId: entry.entityId,
    });
    const selection = { inventoryEntryId: entry.entityId, quantity: 1 };
    await expect(
      discardFromInventoryEntries(
        ctx.db,
        {
          date,
          reason: null,
          items: [selection],
        },
        ctx.actor,
      ),
    ).rejects.toThrow(/Review the stock’s ownership/);
    await expect(
      discardProductUnits(
        ctx.db,
        {
          ...selection,
          productId: material.id,
          date,
          reason: null,
          adjustInventory: true,
        },
        ctx.actor,
      ),
    ).rejects.toThrow(/Review the stock’s ownership/);
    expect(
      (await loadInventoryShelfCare(ctx.db, [entry.entityId])).get(
        entry.entityId,
      )?.groups,
    ).toEqual([
      { tags: ["Needs repair"], quantity: 1 },
      { tags: [tag], quantity: 1 },
    ]);
    const links = await getDb(ctx.db)
      .select()
      .from(inventoryTagTask)
      .where(eq(inventoryTagTask.inventoryEntryId, entry.entityId));
    expect(links).toMatchObject([{ tag, taskId: archived.id }]);
    const lines = await getDb(ctx.db)
      .select()
      .from(expense)
      .where(eq(expense.productId, material.id));
    expect(lines).toEqual([]);

    await getDb(ctx.db)
      .update(inventoryTagTask)
      .set({ tag: "Needs repair" })
      .where(eq(inventoryTagTask.inventoryEntryId, entry.entityId));
    const { items } = await discardFromInventoryEntries(
      ctx.db,
      {
        date,
        reason: null,
        items: [selection],
      },
      ctx.actor,
    );
    expect(items[0]?.inventory).toMatchObject({
      removed: false,
      remainingValue: 1,
    });
    const retained = await getDb(ctx.db)
      .select()
      .from(inventoryTagTask)
      .where(eq(inventoryTagTask.inventoryEntryId, entry.entityId));
    expect(retained).toMatchObject([
      { tag: "Needs repair", taskId: archived.id },
    ]);
  });

  it("validates the bulk discard quantity after a concurrent reduction commits", async () => {
    const material = await item();
    const entry = await shelf(material.id, "Synthetic recounted shelf", {
      amount: { value: 4, unit: "each" },
    });
    const { loser } = await raceUniqueInsert(ctx, {
      winner: ({ markWinnerReady, releaseSignal }) =>
        withTransactionDatabase(ctx.db, async (db) => {
          await getDb(db)
            .update(inventoryEntry)
            .set({ amountValue: 1 })
            .where(eq(inventoryEntry.id, entry.entityId));
          markWinnerReady();
          await releaseSignal;
        }),
      loser: () =>
        discardFromInventoryEntries(
          ctx.db,
          {
            date,
            reason: null,
            items: [{ inventoryEntryId: entry.entityId, quantity: 3 }],
          },
          ctx.actor,
        ).catch((error: unknown) => error),
    });
    expect(loser).toMatchObject({
      message: expect.stringContaining("it holds 1"),
    });
    const [stock] = await getDb(ctx.db)
      .select()
      .from(inventoryEntry)
      .where(eq(inventoryEntry.id, entry.entityId));
    expect(stock).toMatchObject({ amountValue: 1, deletedAt: null });
    expect(
      await getDb(ctx.db)
        .select()
        .from(expense)
        .where(eq(expense.productId, material.id)),
    ).toEqual([]);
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
