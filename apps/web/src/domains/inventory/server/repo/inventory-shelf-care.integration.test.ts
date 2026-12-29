import {
  parseShortcodeFor,
  type LedgerPartyId,
  type LedgerPartyShortcode,
  type LocationId,
  type ProductId,
} from "@cubby/schemas/identifiers";
import type { InventoryShelfCare } from "@cubby/schemas/inventory-shelf";
import { eq } from "drizzle-orm";
import { TEST_ACTOR, withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { createLedgerParty } from "~/domains/ledger-party/server/repo/ledger-party";
import { deleteProducts } from "~/domains/product/server/repo/crud";
import { discardFromInventoryEntries } from "~/domains/product/server/repo/discard";
import { mergeProducts } from "~/domains/product/server/repo/merge";
import { createTask, deleteTasks } from "~/domains/task/server/repo/crud";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { getDb, withTransactionDatabase } from "~/server/db/helpers/core";
import { inventoryEntry, product, task } from "~/server/db/schema";
import {
  createLocationFixture,
  createProductFixture,
  makeLocationInput,
  makeProductInput,
} from "~/server/testing/repo.fixtures";

import {
  addInventoryEntries,
  getInventoryLocationSnapshotToken,
  moveInventoryEntries,
  reconcileLocationSession,
} from "./bulk";
import {
  deleteInventoryEntries,
  insertInventoryEntry,
  updateInventoryEntry,
} from "./crud";
import {
  emptyInventoryShelfCare,
  loadInventoryShelfCare,
  saveInventoryShelfCare,
} from "./inventory-shelf-care";
import { setInventoryOwnership } from "./ownership-mutations";

describe("stock tag transactions", () => {
  const ctx = withTestDb();
  const seedProduct = (name: string) =>
    createProductFixture(ctx.db, makeProductInput({ name }), TEST_ACTOR);
  const seedLocation = (name: string) =>
    createLocationFixture(ctx.db, makeLocationInput({ name }), TEST_ACTOR);
  const seedOwner = (name: string) =>
    createLedgerParty(
      ctx.db,
      { name, kind: "member", notes: null },
      TEST_ACTOR,
    );
  const seedEntry = (
    productId: ProductId,
    locationId: LocationId,
    value: number,
    care: Partial<InventoryShelfCare>,
    ownerLedgerPartyId?: LedgerPartyId,
    unit = "each",
  ) =>
    withTransactionDatabase(ctx.db, async (db) => {
      const { id } = await insertInventoryEntry(
        db,
        {
          productId,
          locationId,
          amount: { value, unit },
          ...(ownerLedgerPartyId
            ? { ownershipMode: "explicit", ownerLedgerPartyId }
            : {}),
        },
        TEST_ACTOR,
      );
      await saveInventoryShelfCare(db, id, {
        ...emptyInventoryShelfCare,
        ...care,
      });
      return id;
    });

  const seedReminder = async (
    name: string,
    assigneeId: LedgerPartyShortcode | null = null,
    tag = "Needs tailoring",
  ) => {
    const dueDate = "2027-02-07";
    const task = await createTask(
      ctx.db,
      {
        name,
        status: "not_started",
        trade: "crafts",
        assigneeId,
        projectId: null,
        parentTaskId: null,
        subjectProductId: null,
        sortOrder: null,
        due: { start: dueDate, end: null },
      },
      TEST_ACTOR,
    );
    return {
      id: parseShortcodeFor("task", task.output.id),
      tag,
      dueDate,
      done: false,
    };
  };

  it.each(["move", "reconcile"] as const)(
    "preserves one live task per tag during a %s fold",
    async (method) => {
      const garment = await seedProduct("Synthetic vest");
      const shelf = await seedLocation("Synthetic vest shelf");
      const drawer = await seedLocation("Synthetic vest drawer");
      const owner = await seedOwner("Synthetic vest owner");
      const reminder = await seedReminder("Alter synthetic vest");
      const repair = await seedReminder(
        "Repair synthetic vest",
        null,
        "Needs repair",
      );
      const source = await seedEntry(
        garment.entityId,
        shelf.entityId,
        1,
        {
          groups: [{ tags: [repair.tag, reminder.tag], quantity: 1 }],
          reminders: [repair, reminder],
        },
        owner.entityId,
      );
      const target = await seedEntry(
        garment.entityId,
        drawer.entityId,
        1,
        {},
        owner.entityId,
      );
      const fold = async () => {
        if (method === "move") {
          return moveInventoryEntries(
            ctx.db,
            {
              items: [
                { inventoryEntryId: source, targetLocationId: drawer.entityId },
              ],
            },
            TEST_ACTOR,
          );
        }
        return reconcileLocationSession(
          ctx.db,
          {
            locationId: shelf.entityId,
            expectedInventoryEntryIds: [source],
            snapshotUpdatedAt: null,
            snapshotToken: await getInventoryLocationSnapshotToken(
              ctx.db,
              shelf.entityId,
            ),
            resolutions: [
              {
                kind: "relocate",
                inventoryEntryId: source,
                targetLocationId: drawer.entityId,
              },
            ],
          },
          TEST_ACTOR,
        );
      };

      const setDate = (dueDate: string | null) =>
        getDb(ctx.db)
          .update(task)
          .set({ dueDate })
          .where(eq(task.shortcode, reminder.id));
      await setDate(null);
      await expect(fold()).rejects.toThrow(/undated stock reminder/);
      expect(
        (await loadInventoryShelfCare(ctx.db, [source])).get(source)?.reminders,
      ).toEqual([repair, { ...reminder, dueDate: null }]);

      await setDate(reminder.dueDate);
      await fold();
      expect([
        ...(await loadInventoryShelfCare(ctx.db, [source, target])),
      ]).toEqual([
        [
          target,
          {
            ...emptyInventoryShelfCare,
            groups: [{ tags: [repair.tag, reminder.tag], quantity: 1 }],
            reminders: [repair, reminder],
          },
        ],
      ]);
    },
  );

  it.each(["dated", "undated"] as const)(
    "holds owner changes while a %s tailoring task is live",
    async (dateState) => {
      const garment = await seedProduct("Synthetic coat");
      const shelf = await seedLocation("Synthetic coat rack");
      const owner = await createLedgerParty(
        ctx.db,
        { name: "Synthetic first owner", kind: "member", notes: null },
        TEST_ACTOR,
      );
      const other = await createLedgerParty(
        ctx.db,
        { name: "Synthetic second owner", kind: "member", notes: null },
        TEST_ACTOR,
      );
      const reminder = await seedReminder(
        "Alter synthetic coat",
        parseShortcodeFor("ledgerParty", owner.output.id),
      );
      const source = await seedEntry(
        garment.entityId,
        shelf.entityId,
        1,
        {
          groups: [{ tags: [reminder.tag], quantity: 1 }],
          reminders: [reminder],
        },
        owner.entityId,
      );
      if (dateState === "undated") {
        await getDb(ctx.db)
          .update(task)
          .set({ dueDate: null })
          .where(eq(task.shortcode, reminder.id));
      }
      const transfer = () =>
        setInventoryOwnership(
          ctx.db,
          source,
          {
            mode: "explicit",
            ownerId: parseShortcodeFor("ledgerParty", other.output.id),
          },
          undefined,
          TEST_ACTOR,
        );
      const hold = /before changing this stock’s owner/;
      await expect(transfer()).rejects.toThrow(hold);
      await expect(
        updateInventoryEntry(
          ctx.db,
          source,
          {
            ownerLedgerPartyId: other.entityId,
            amount: { value: 2, unit: "each" },
          },
          TEST_ACTOR,
        ),
      ).rejects.toThrow(hold);
      const target = await seedEntry(
        garment.entityId,
        shelf.entityId,
        1,
        {},
        other.entityId,
      );
      await expect(transfer()).rejects.toThrow(hold);
      const [remaining] = await getDb(ctx.db)
        .select()
        .from(inventoryEntry)
        .where(eq(inventoryEntry.id, source));
      expect(remaining).toMatchObject({
        ownerLedgerPartyId: owner.entityId,
        amountValue: 1,
        deletedAt: null,
      });
      const care = await loadInventoryShelfCare(ctx.db, [source, target]);
      expect(care.get(source)?.reminders).toEqual([
        {
          ...reminder,
          dueDate: dateState === "undated" ? null : reminder.dueDate,
        },
      ]);
      expect(care.get(target)).toBeUndefined();

      await deleteTasks(ctx.db, [reminder.id], TEST_ACTOR);
      await expect(transfer()).rejects.toThrow("Clear the archived reminder");
      await saveInventoryShelfCare(ctx.db, source, emptyInventoryShelfCare);
      await expect(transfer()).resolves.toEqual([target]);
    },
  );

  it("keeps tagged pieces through a move fold and rejects an ambiguous recount", async () => {
    const garment = await seedProduct("Synthetic shirt");
    const shelf = await seedLocation("Synthetic shelf");
    const drawer = await seedLocation("Synthetic drawer");
    const source = await seedEntry(garment.entityId, shelf.entityId, 2, {
      groups: [{ tags: ["Needs tailoring"], quantity: 1 }],
    });
    const target = await seedEntry(garment.entityId, drawer.entityId, 1, {
      groups: [{ tags: ["Needs tailoring", "To discard"], quantity: 1 }],
    });

    await expect(
      moveInventoryEntries(
        ctx.db,
        {
          items: [
            {
              inventoryEntryId: source,
              targetLocationId: drawer.entityId,
              quantity: { value: 1, unit: "each" },
            },
          ],
        },
        TEST_ACTOR,
      ),
    ).rejects.toThrow(/different tags/);
    await moveInventoryEntries(
      ctx.db,
      {
        items: [
          { inventoryEntryId: source, targetLocationId: drawer.entityId },
        ],
      },
      TEST_ACTOR,
    );
    const care = await loadInventoryShelfCare(ctx.db, [source, target]);
    expect([...care]).toEqual([
      [
        target,
        {
          ...emptyInventoryShelfCare,
          groups: expect.arrayContaining([
            { tags: ["Needs tailoring"], quantity: 1 },
            { tags: ["Needs tailoring", "To discard"], quantity: 1 },
          ]),
        },
      ],
    ]);

    const snapshotToken = await getInventoryLocationSnapshotToken(
      ctx.db,
      drawer.entityId,
    );
    await expect(
      reconcileLocationSession(
        ctx.db,
        {
          locationId: drawer.entityId,
          expectedInventoryEntryIds: [target],
          snapshotUpdatedAt: null,
          snapshotToken,
          resolutions: [
            {
              kind: "adjust",
              inventoryEntryId: target,
              amount: { value: 2, unit: "each" },
            },
          ],
        },
        TEST_ACTOR,
      ),
    ).rejects.toThrow(/different tags/);
    const [remaining] = await getDb(ctx.db)
      .select({ value: inventoryEntry.amountValue })
      .from(inventoryEntry)
      .where(eq(inventoryEntry.id, target));
    expect(remaining?.value).toBe(3);
    expect(await loadInventoryShelfCare(ctx.db, [target])).toEqual(care);
  });

  it("keeps measured tags on the whole quantity through adding, moving, and discarding", async () => {
    const material = await seedProduct("Synthetic clay");
    const shelf = await seedLocation("Synthetic clay shelf");
    const drawer = await seedLocation("Synthetic clay drawer");
    const tags = ["For sculpture", "Keep covered"];
    const source = await seedEntry(
      material.entityId,
      shelf.entityId,
      2,
      { groups: [{ tags, quantity: 2 }] },
      undefined,
      "kg",
    );
    await addInventoryEntries(
      ctx.db,
      {
        locationId: shelf.entityId,
        items: [
          { productId: material.entityId, amount: { value: 0.5, unit: "kg" } },
        ],
      },
      TEST_ACTOR,
    );
    expect(
      (await loadInventoryShelfCare(ctx.db, [source])).get(source)?.groups,
    ).toEqual([{ tags, quantity: 2.5 }]);

    await moveInventoryEntries(
      ctx.db,
      {
        items: [
          {
            inventoryEntryId: source,
            targetLocationId: drawer.entityId,
            quantity: { value: 0.5, unit: "kg" },
          },
        ],
      },
      TEST_ACTOR,
    );
    const [target] = await getDb(ctx.db)
      .select({ id: inventoryEntry.id, amount: inventoryEntry.amountValue })
      .from(inventoryEntry)
      .where(eq(inventoryEntry.locationId, drawer.entityId));
    expect(target?.amount).toBe(0.5);
    if (!target) throw new Error("Expected moved measured stock");
    const moved = await loadInventoryShelfCare(ctx.db, [source, target.id]);
    expect(moved.get(source)?.groups).toEqual([{ tags, quantity: 2 }]);
    expect(moved.get(target.id)?.groups).toEqual([{ tags, quantity: 0.5 }]);

    await discardFromInventoryEntries(
      ctx.db,
      {
        items: [{ inventoryEntryId: target.id, quantity: 0.25 }],
        date: "2026-01-02",
        reason: null,
      },
      TEST_ACTOR,
    );
    expect(
      (await loadInventoryShelfCare(ctx.db, [target.id])).get(target.id)
        ?.groups,
    ).toEqual([{ tags, quantity: 0.25 }]);
  });

  it("keeps private notes on the source when tagged pieces get a new owner", async () => {
    const item = await seedProduct("Synthetic socket");
    const shelf = await seedLocation("Synthetic socket shelf");
    const owner = await createLedgerParty(
      ctx.db,
      { name: "Synthetic socket owner", kind: "member", notes: null },
      TEST_ACTOR,
    );
    const notes = "Private stock notes";
    const tags = ["Spare"];
    const originalOwner = await seedOwner("Synthetic original socket owner");
    const source = await seedEntry(
      item.entityId,
      shelf.entityId,
      2,
      {
        groups: [{ tags, quantity: 2 }],
        notes,
      },
      originalOwner.entityId,
    );
    const transfer = (quantity: number) =>
      setInventoryOwnership(
        ctx.db,
        source,
        {
          mode: "explicit",
          ownerId: parseShortcodeFor("ledgerParty", owner.output.id),
        },
        quantity,
        TEST_ACTOR,
      );

    await expect(transfer(2)).rejects.toThrow(
      /before changing this stock’s owner/,
    );
    const [, target] = await transfer(1);
    if (!target) throw new Error("Expected separate stock for the new owner");
    const care = await loadInventoryShelfCare(ctx.db, [source, target]);
    expect(care.get(source)).toEqual({
      ...emptyInventoryShelfCare,
      groups: [{ tags, quantity: 1 }],
      notes,
    });
    expect(care.get(target)).toEqual({
      ...emptyInventoryShelfCare,
      groups: [{ tags, quantity: 1 }],
    });
  });

  it("preserves remaining care and its active reminder during generic discard", async () => {
    const garment = await seedProduct("Synthetic trousers");
    const shelf = await seedLocation("Synthetic storage");
    const reminder = await seedReminder("Alter synthetic trousers");
    const owner = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic trousers owner",
      kind: "member",
      userId: TEST_ACTOR.userId,
    });
    const id = await seedEntry(
      garment.entityId,
      shelf.entityId,
      3,
      {
        groups: [
          { tags: [reminder.tag], quantity: 1 },
          { tags: [reminder.tag, "To discard"], quantity: 1 },
        ],
        reminders: [reminder],
      },
      owner.id,
    );
    const discard = (quantity: number) =>
      discardFromInventoryEntries(
        ctx.db,
        {
          items: [{ inventoryEntryId: id, quantity }],
          date: "2026-01-02",
          reason: null,
        },
        TEST_ACTOR,
      );

    await discard(1);
    const expected = {
      ...emptyInventoryShelfCare,
      groups: [{ tags: [reminder.tag], quantity: 1 }],
      reminders: [reminder],
    };
    expect((await loadInventoryShelfCare(ctx.db, [id])).get(id)).toEqual(
      expected,
    );
    await discard(2);
    expect(
      (await loadInventoryShelfCare(ctx.db, [id])).get(id),
    ).toBeUndefined();
    const [savedTask] = await getDb(ctx.db)
      .select({
        deletedAt: task.deletedAt,
        status: task.status,
        dueDate: task.dueDate,
      })
      .from(task)
      .where(eq(task.shortcode, reminder.id));
    expect(savedTask).toEqual({
      deletedAt: null,
      status: "not_started",
      dueDate: reminder.dueDate,
    });
    const [row] = await getDb(ctx.db)
      .select({
        value: inventoryEntry.amountValue,
        deletedAt: inventoryEntry.deletedAt,
      })
      .from(inventoryEntry)
      .where(eq(inventoryEntry.id, id));
    expect(row).toEqual({ value: 2, deletedAt: expect.any(Date) });
  });

  it("holds inventory and product deletion while a linked stock reminder is live", async () => {
    const garment = await seedProduct("Synthetic jacket");
    const shelf = await seedLocation("Synthetic rack");
    const reminderName = "Alter synthetic jacket";
    const reminder = await seedReminder(reminderName);
    const owner = await seedOwner("Synthetic jacket owner");
    const id = await seedEntry(
      garment.entityId,
      shelf.entityId,
      1,
      {
        groups: [{ tags: [reminder.tag], quantity: 1 }],
        reminders: [reminder],
      },
      owner.entityId,
    );
    const removeProduct = () =>
      deleteProducts(ctx.db, [garment.entityId], TEST_ACTOR);
    const message =
      /“Alter synthetic jacket” in Tasks before deleting this record/;

    await expect(removeProduct()).rejects.toThrow(message);
    await expect(
      deleteInventoryEntries(ctx.db, [id], TEST_ACTOR),
    ).rejects.toThrow(message);
    const [live] = await getDb(ctx.db)
      .select({ deletedAt: inventoryEntry.deletedAt })
      .from(inventoryEntry)
      .where(eq(inventoryEntry.id, id));
    expect(live?.deletedAt).toBeNull();

    // A legacy stock tombstone can still reference a live reminder.
    await getDb(ctx.db)
      .update(inventoryEntry)
      .set({ deletedAt: new Date() })
      .where(eq(inventoryEntry.id, id));
    await expect(removeProduct()).rejects.toThrow(message);
    expect(
      (await loadInventoryShelfCare(ctx.db, [id])).get(id)?.reminders,
    ).toEqual([reminder]);

    await deleteTasks(ctx.db, [reminder.id], TEST_ACTOR);
    await expect(removeProduct()).resolves.toMatchObject({ deleted: 1 });
    const [deleted] = await getDb(ctx.db)
      .select({ deletedAt: product.deletedAt })
      .from(product)
      .where(eq(product.id, garment.entityId));
    expect(deleted?.deletedAt).toBeInstanceOf(Date);
  });

  it("sums care when a product merge folds two inventory entries", async () => {
    const keeper = await seedProduct("Synthetic top");
    const loser = await seedProduct("Synthetic blouse");
    const shelf = await seedLocation("Synthetic clothes shelf");
    const owner = await seedOwner("Synthetic clothes owner");
    const target = await seedEntry(
      keeper.entityId,
      shelf.entityId,
      1,
      {
        groups: [{ tags: ["Needs tailoring"], quantity: 1 }],
      },
      owner.entityId,
    );
    await seedEntry(
      loser.entityId,
      shelf.entityId,
      2,
      {
        groups: [
          { tags: ["Needs tailoring", "To discard"], quantity: 1 },
          { tags: ["To discard"], quantity: 1 },
        ],
        notes: "Shoulders fit",
      },
      owner.entityId,
    );

    await mergeProducts(
      ctx.db,
      { keepId: keeper.id, mergeIds: [loser.id] },
      TEST_ACTOR,
    );
    expect(
      (await loadInventoryShelfCare(ctx.db, [target])).get(target),
    ).toEqual({
      ...emptyInventoryShelfCare,
      groups: expect.arrayContaining([
        { tags: ["Needs tailoring"], quantity: 1 },
        { tags: ["Needs tailoring", "To discard"], quantity: 1 },
        { tags: ["To discard"], quantity: 1 },
      ]),
      notes: "Shoulders fit",
    });
    const [row] = await getDb(ctx.db)
      .select({ value: inventoryEntry.amountValue })
      .from(inventoryEntry)
      .where(eq(inventoryEntry.id, target));
    expect(row?.value).toBe(3);
  });
});
