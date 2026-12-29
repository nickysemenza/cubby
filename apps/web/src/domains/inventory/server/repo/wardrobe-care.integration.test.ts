import {
  parseShortcodeFor,
  type LedgerPartyId,
  type LedgerPartyShortcode,
  type LocationId,
  type ProductId,
} from "@cubby/schemas/identifiers";
import type { WardrobeCare } from "@cubby/schemas/wardrobe";
import { eq } from "drizzle-orm";
import { TEST_ACTOR, withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { createLedgerParty } from "~/domains/ledger-party/server/repo/ledger-party";
import { deleteProducts } from "~/domains/product/server/repo/crud";
import { discardFromInventoryEntries } from "~/domains/product/server/repo/discard";
import { mergeProducts } from "~/domains/product/server/repo/merge";
import { createTask, deleteTasks } from "~/domains/task/server/repo/crud";
import { getDb, withTransactionDatabase } from "~/server/db/helpers/core";
import { inventoryEntry, product, task } from "~/server/db/schema";
import {
  createLocationFixture,
  createProductFixture,
  makeLocationInput,
  makeProductInput,
} from "~/server/testing/repo.fixtures";

import {
  getInventoryLocationSnapshotToken,
  moveInventoryEntries,
  reconcileLocationSession,
} from "./bulk";
import {
  deleteInventoryEntries,
  insertInventoryEntry,
  updateInventoryEntry,
} from "./crud";
import { setInventoryOwnership } from "./ownership-mutations";
import {
  emptyWardrobeCare,
  loadWardrobeCare,
  saveWardrobeCare,
} from "./wardrobe-care";

describe("wardrobe care stock transactions", () => {
  const ctx = withTestDb();
  const seedProduct = (name: string) =>
    createProductFixture(ctx.db, makeProductInput({ name }), TEST_ACTOR);
  const seedLocation = (name: string) =>
    createLocationFixture(ctx.db, makeLocationInput({ name }), TEST_ACTOR);
  const seedEntry = (
    productId: ProductId,
    locationId: LocationId,
    value: number,
    care: Partial<WardrobeCare>,
    ownerLedgerPartyId?: LedgerPartyId,
  ) =>
    withTransactionDatabase(ctx.db, async (db) => {
      const { id } = await insertInventoryEntry(
        db,
        {
          productId,
          locationId,
          amount: { value, unit: "each" },
          ...(ownerLedgerPartyId
            ? { ownershipMode: "explicit", ownerLedgerPartyId }
            : {}),
        },
        TEST_ACTOR,
      );
      await saveWardrobeCare(db, id, { ...emptyWardrobeCare, ...care });
      return id;
    });

  const seedReminder = async (
    name: string,
    assigneeId: LedgerPartyShortcode | null = null,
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
    return { id: parseShortcodeFor("task", task.output.id), dueDate };
  };

  it.each(["move", "reconcile"] as const)(
    "preserves exactly one live reminder during a %s fold",
    async (method) => {
      const garment = await seedProduct("Synthetic vest");
      const shelf = await seedLocation("Synthetic vest shelf");
      const drawer = await seedLocation("Synthetic vest drawer");
      const reminder = await seedReminder("Alter synthetic vest");
      const source = await seedEntry(garment.entityId, shelf.entityId, 1, {
        tailoringCount: 1,
        reminder,
      });
      const target = await seedEntry(garment.entityId, drawer.entityId, 1, {});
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
      await expect(fold()).rejects.toThrow(/undated tailoring reminder/);
      expect(
        (await loadWardrobeCare(ctx.db, [source])).get(source)?.reminder,
      ).toEqual({ id: reminder.id, dueDate: null });

      await setDate(reminder.dueDate);
      await fold();
      expect([...(await loadWardrobeCare(ctx.db, [source, target]))]).toEqual([
        [target, { ...emptyWardrobeCare, tailoringCount: 1, reminder }],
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
          tailoringCount: 1,
          reminder,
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
      const hold = /before changing the garment’s owner/;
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
      const care = await loadWardrobeCare(ctx.db, [source, target]);
      expect(care.get(source)?.reminder).toEqual({
        ...reminder,
        dueDate: dateState === "undated" ? null : reminder.dueDate,
      });
      expect(care.get(target)?.reminder).toBeUndefined();

      await deleteTasks(ctx.db, [reminder.id], TEST_ACTOR);
      await expect(transfer()).resolves.toEqual([target]);
    },
  );

  it("keeps marked pieces through a move fold and rejects an ambiguous recount", async () => {
    const garment = await seedProduct("Synthetic shirt");
    const shelf = await seedLocation("Synthetic shelf");
    const drawer = await seedLocation("Synthetic drawer");
    const source = await seedEntry(garment.entityId, shelf.entityId, 2, {
      tailoringCount: 1,
    });
    const target = await seedEntry(garment.entityId, drawer.entityId, 1, {
      tailoringCount: 1,
      discardCount: 1,
      bothCount: 1,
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
    ).rejects.toThrow(/different care markers/);
    await moveInventoryEntries(
      ctx.db,
      {
        items: [
          { inventoryEntryId: source, targetLocationId: drawer.entityId },
        ],
      },
      TEST_ACTOR,
    );
    const care = await loadWardrobeCare(ctx.db, [source, target]);
    expect([...care]).toEqual([
      [
        target,
        {
          ...emptyWardrobeCare,
          tailoringCount: 2,
          discardCount: 1,
          bothCount: 1,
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
    ).rejects.toThrow(/different care markers/);
    const [remaining] = await getDb(ctx.db)
      .select({ value: inventoryEntry.amountValue })
      .from(inventoryEntry)
      .where(eq(inventoryEntry.id, target));
    expect(remaining?.value).toBe(3);
    expect(await loadWardrobeCare(ctx.db, [target])).toEqual(care);
  });

  it("preserves remaining care and its active reminder during generic discard", async () => {
    const garment = await seedProduct("Synthetic trousers");
    const shelf = await seedLocation("Synthetic storage");
    const reminder = await seedReminder("Alter synthetic trousers");
    const id = await seedEntry(garment.entityId, shelf.entityId, 3, {
      bothCount: 1,
      tailoringCount: 2,
      discardCount: 1,
      reminder,
    });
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
    const expected = { ...emptyWardrobeCare, tailoringCount: 1, reminder };
    expect((await loadWardrobeCare(ctx.db, [id])).get(id)).toEqual(expected);
    await expect(discard(2)).rejects.toThrow(/Clear the tailoring reminder/);
    expect((await loadWardrobeCare(ctx.db, [id])).get(id)).toEqual(expected);
    const [row] = await getDb(ctx.db)
      .select({
        value: inventoryEntry.amountValue,
        deletedAt: inventoryEntry.deletedAt,
      })
      .from(inventoryEntry)
      .where(eq(inventoryEntry.id, id));
    expect(row).toEqual({ value: 2, deletedAt: null });
  });

  it("holds inventory and product deletion while a linked tailoring reminder is live", async () => {
    const garment = await seedProduct("Synthetic jacket");
    const shelf = await seedLocation("Synthetic rack");
    const reminderName = "Alter synthetic jacket";
    const reminder = await seedReminder(reminderName);
    const id = await seedEntry(garment.entityId, shelf.entityId, 1, {
      tailoringCount: 1,
      reminder,
    });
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
    expect((await loadWardrobeCare(ctx.db, [id])).get(id)?.reminder).toEqual(
      reminder,
    );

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
    const target = await seedEntry(keeper.entityId, shelf.entityId, 1, {
      tailoringCount: 1,
    });
    await seedEntry(loser.entityId, shelf.entityId, 2, {
      bothCount: 1,
      tailoringCount: 1,
      discardCount: 2,
      fitNotes: "Shoulders fit",
    });

    await mergeProducts(
      ctx.db,
      { keepId: keeper.id, mergeIds: [loser.id] },
      TEST_ACTOR,
    );
    expect((await loadWardrobeCare(ctx.db, [target])).get(target)).toEqual({
      ...emptyWardrobeCare,
      tailoringCount: 2,
      discardCount: 2,
      bothCount: 1,
      fitNotes: "Shoulders fit",
    });
    const [row] = await getDb(ctx.db)
      .select({ value: inventoryEntry.amountValue })
      .from(inventoryEntry)
      .where(eq(inventoryEntry.id, target));
    expect(row?.value).toBe(3);
  });
});
