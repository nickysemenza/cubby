import { buildActorContext } from "@cubby/schemas/context";
import {
  parseShortcodeFor,
  type InventoryId,
} from "@cubby/schemas/identifiers";
import { testUserId } from "@cubby/schemas/testing";
import type { EditWardrobeInput } from "@cubby/schemas/wardrobe";
import { and, eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { updateProduct } from "~/domains/product/server/repo/crud";
import { deleteTasks, updateTask } from "~/domains/task/server/repo/crud";
import { householdLocalDate } from "~/lib/household-date";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { assignmentsInForce } from "~/server/ai/fields/repo/field-decisions";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  expense,
  inventoryEntry,
  product,
  productCategory,
  task,
  user,
} from "~/server/db/schema";
import { wardrobeWriteReceipt } from "~/server/db/tables/wardrobe-write";
import { resolveLiveShortcode } from "~/server/generic/shortcode/repo/shortcode-resolver";
import {
  createLocationFixture,
  makeLocationInput,
} from "~/server/testing/repo.fixtures";

import { insertInventoryEntry } from "./crud";
import { loadWardrobeCare } from "./wardrobe-care";
import { readWardrobe } from "./wardrobe-read";
import { wardrobeUndoPlan } from "./wardrobe-undo-plan";
import { editWardrobe, undoWardrobe } from "./wardrobe-write";
import { loadWardrobeVersions, wardrobeRevision } from "./wardrobe-write-state";

describe("Wardrobe writes", () => {
  const ctx = withTestDb();

  async function stock(quantity: number, legacyColor = false) {
    const owner = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic Wardrobe Owner",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const [apparel] = await getDb(ctx.db)
      .select({ id: productCategory.id })
      .from(productCategory)
      .where(
        and(
          eq(productCategory.feature, "apparel"),
          notDeleted(productCategory),
        ),
      );
    if (!apparel)
      throw new Error("No Apparel category in the fixture database.");
    const category = await insertFieldsFixture(ctx.db, "productCategory", {
      name: "Synthetic Apparel",
      parentId: apparel.id,
    });
    const variant = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic Pullover",
      categoryId: category.id,
      color: legacyColor ? "Navy" : "Evening Indigo",
      colorFamily: legacyColor ? null : "Navy",
    });
    const location = await createLocationFixture(
      ctx.db,
      makeLocationInput({
        name: "Synthetic Wardrobe Shelf",
      }),
      ctx.actor,
    );
    const item = await insertInventoryEntry(
      ctx.db,
      {
        productId: variant.id,
        locationId: location.entityId,
        amount: { value: quantity, unit: "each" },
        ownershipMode: "explicit",
        ownerLedgerPartyId: owner.id,
      },
      ctx.actor,
    );
    return {
      ...item,
      variant,
      locationId: location.entityId,
      shortcode: parseShortcodeFor("inventory", item.shortcode),
    };
  }

  async function request(
    item: { id: InventoryId; shortcode: EditWardrobeInput["inventoryId"] },
    change: EditWardrobeInput["change"],
  ) {
    const version = (await loadWardrobeVersions(ctx.db, [item.id])).get(
      item.id,
    );
    if (!version) throw new Error("No version for the synthetic garment.");
    return {
      inventoryId: item.shortcode,
      version,
      requestId: crypto.randomUUID(),
      change,
    };
  }

  it("revalidates shared impact and restores the previous decision and colorway", async () => {
    const item = await stock(1);
    const stale = await request(item, {
      kind: "correction",
      clear: ["colorFamily"],
      confirmShared: true,
    });
    const otherUser = testUserId("synthetic-wardrobe-other");
    await getDb(ctx.db).insert(user).values({
      id: otherUser,
      name: "Synthetic Other Owner",
      email: "wardrobe-other@example.test",
    });
    const other = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic Other Owner",
      kind: "member",
      userId: otherUser,
    });
    await insertInventoryEntry(
      ctx.db,
      {
        productId: item.variant.id,
        locationId: item.locationId,
        amount: { value: 1, unit: "each" },
        ownershipMode: "explicit",
        ownerLedgerPartyId: other.id,
      },
      ctx.actor,
    );

    await expect(editWardrobe(ctx.db, ctx.actor, stale)).rejects.toThrow(
      "Wardrobe changed",
    );
    const unconfirmed = await request(item, {
      kind: "correction",
      clear: ["colorFamily"],
    });
    await expect(editWardrobe(ctx.db, ctx.actor, unconfirmed)).rejects.toThrow(
      "confirm the shared change",
    );
    const confirmed = await request(item, {
      kind: "correction",
      clear: ["colorFamily"],
      confirmShared: true,
    });
    await expect(
      editWardrobe(ctx.db, buildActorContext(otherUser), confirmed),
    ).rejects.toThrow("Only the owner");
    const saved = await editWardrobe(ctx.db, ctx.actor, confirmed);
    const held = () =>
      assignmentsInForce(ctx.db, "product", item.variant.id, ["colorFamily"]);
    expect((await held()).get("colorFamily")).toEqual({
      kind: "none",
      value: null,
    });
    const read = async () =>
      (
        await getDb(ctx.db)
          .select()
          .from(product)
          .where(eq(product.id, item.variant.id))
      )[0];
    expect(await read()).toMatchObject({
      colorFamily: null,
      color: "Evening Indigo",
    });
    await undoWardrobe(ctx.db, ctx.actor, {
      undoToken: saved.undoToken,
      requestId: crypto.randomUUID(),
    });
    expect((await held()).get("colorFamily")).toEqual({
      kind: "set",
      value: "Navy",
    });
    expect(await read()).toMatchObject({
      colorFamily: "Navy",
      color: "Evening Indigo",
    });
  });

  it("holds undo after a separate save confirms the same value", async () => {
    const item = await stock(1);
    const saved = await editWardrobe(
      ctx.db,
      ctx.actor,
      await request(item, {
        kind: "correction",
        colorFamily: "Black",
      }),
    );
    await updateProduct(
      ctx.db,
      item.variant.id,
      { colorFamily: "Black" },
      ctx.actor,
    );
    await expect(
      undoWardrobe(ctx.db, ctx.actor, {
        undoToken: saved.undoToken,
        requestId: crypto.randomUUID(),
      }),
    ).rejects.toThrow("Wardrobe changed");
  });

  async function stockWithReminder() {
    const item = await stock(1);
    await editWardrobe(
      ctx.db,
      ctx.actor,
      await request(item, {
        kind: "actions",
        tailoringCount: 1,
        discardCount: 1,
        bothCount: 1,
      }),
    );
    await editWardrobe(
      ctx.db,
      ctx.actor,
      await request(item, { kind: "reminder", dueDate: "2030-01-02" }),
    );
    const readCare = async () =>
      (await loadWardrobeCare(ctx.db, [item.id])).get(item.id);
    const reminder = (await readCare())?.reminder;
    if (!reminder) throw new Error("No synthetic tailoring reminder.");
    return { item, reminder, readCare };
  }

  const clearMarkers = {
    kind: "actions",
    tailoringCount: 0,
    discardCount: 1,
    bothCount: 0,
  } as const;
  const discardItem = {
    kind: "discard",
    quantity: 1,
    confirmed: true,
  } as const;
  const clearReminder = { kind: "reminder", dueDate: null } as const;
  const reschedule = { kind: "reminder", dueDate: "2030-01-03" } as const;

  it("retries a full discard once and restores the original stock and tailoring task", async () => {
    const { item, reminder, readCare } = await stockWithReminder();
    const before = await readCare();
    expect(before?.reminder?.dueDate).toBe("2030-01-02");
    const countExits = () =>
      getDb(ctx.db)
        .select()
        .from(expense)
        .where(
          and(eq(expense.productId, item.variant.id), notDeleted(expense)),
        );
    await expect(
      editWardrobe(
        ctx.db,
        ctx.actor,
        await request(item, {
          kind: "discard",
          quantity: 2,
          confirmed: true,
        }),
      ),
    ).rejects.toThrow("number of pieces");
    expect(await countExits()).toEqual([]);
    expect(await readCare()).toEqual(before);

    const input = await request(item, {
      kind: "discard",
      quantity: 1,
      confirmed: true,
    });
    const [saved, retry] = await Promise.all([
      editWardrobe(ctx.db, ctx.actor, input),
      editWardrobe(ctx.db, ctx.actor, input),
    ]);
    expect(retry).toEqual(saved);
    await expect(
      editWardrobe(ctx.db, ctx.actor, {
        ...input,
        change: { kind: "discard", quantity: 2, confirmed: true },
      }),
    ).rejects.toThrow("request ID was already used");
    expect(await countExits()).toMatchObject([
      {
        cost: 0n,
        productQuantity: -1,
        date: householdLocalDate(),
        trade: null,
        purchaseId: null,
      },
    ]);
    expect(
      await resolveLiveShortcode(ctx.db, item.shortcode, "inventory"),
    ).toBeNull();
    expect(await readCare()).toBeUndefined();
    const readTask = async () =>
      (
        await getDb(ctx.db)
          .select()
          .from(task)
          .where(eq(task.shortcode, reminder.id))
      )[0];
    expect((await readTask())?.deletedAt).toBeInstanceOf(Date);
    const undoRequest = {
      undoToken: saved.undoToken,
      requestId: crypto.randomUUID(),
    };
    const undone = await undoWardrobe(ctx.db, ctx.actor, undoRequest);
    expect(await undoWardrobe(ctx.db, ctx.actor, undoRequest)).toEqual(undone);
    expect(await countExits()).toEqual([]);
    expect(
      await resolveLiveShortcode(ctx.db, item.shortcode, "inventory"),
    ).toBe(item.id);
    expect(await readCare()).toEqual(before);
    expect((await readTask())?.deletedAt).toBeNull();
  });

  it("holds marker removal after the reminder has been completed in Tasks", async () => {
    const { item, reminder, readCare } = await stockWithReminder();
    await updateTask(ctx.db, reminder.id, { status: "done" }, ctx.actor);
    await expect(
      editWardrobe(ctx.db, ctx.actor, await request(item, clearMarkers)),
    ).rejects.toThrow("tailoring reminder changed in Tasks");
    expect(await readCare()).toMatchObject({ tailoringCount: 1, reminder });
    expect(
      await getDb(ctx.db)
        .select()
        .from(task)
        .where(eq(task.shortcode, reminder.id)),
    ).toMatchObject([{ status: "done", deletedAt: null }]);
  });

  it("holds discard after the reminder is assigned to another member", async () => {
    const { item, reminder, readCare } = await stockWithReminder();
    const otherUser = testUserId("synthetic-reminder-other");
    await getDb(ctx.db).insert(user).values({
      id: otherUser,
      name: "Synthetic Other Assignee",
      email: "reminder-other@example.test",
    });
    const assignee = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic Other Assignee",
      kind: "member",
      userId: otherUser,
    });
    await updateTask(
      ctx.db,
      reminder.id,
      { assigneeId: parseShortcodeFor("ledgerParty", assignee.shortcode) },
      ctx.actor,
    );
    await expect(
      editWardrobe(ctx.db, ctx.actor, await request(item, discardItem)),
    ).rejects.toThrow("tailoring reminder changed in Tasks");
    expect(await readCare()).toMatchObject({ tailoringCount: 1, reminder });
    expect(
      await getDb(ctx.db)
        .select()
        .from(task)
        .where(eq(task.shortcode, reminder.id)),
    ).toMatchObject([{ assigneeId: assignee.id, deletedAt: null }]);
    expect(
      await getDb(ctx.db)
        .select()
        .from(expense)
        .where(eq(expense.productId, item.variant.id)),
    ).toEqual([]);
  });

  it("holds a clear or reschedule after a date-only edit in Tasks and a Wardrobe refresh", async () => {
    const { item, reminder, readCare } = await stockWithReminder();
    await updateTask(
      ctx.db,
      reminder.id,
      { due: { start: "2030-01-10", end: null } },
      ctx.actor,
    );
    for (const change of [clearReminder, reschedule]) {
      await expect(
        editWardrobe(ctx.db, ctx.actor, await request(item, change)),
      ).rejects.toThrow("tailoring reminder changed in Tasks");
    }
    expect((await readCare())?.reminder).toEqual({
      id: reminder.id,
      dueDate: "2030-01-10",
    });
  });

  it("holds reminder removal after the task is added to a project", async () => {
    const { item, reminder, readCare } = await stockWithReminder();
    const project = await insertFieldsFixture(ctx.db, "project", {
      name: "Synthetic tailoring project",
    });
    await updateTask(
      ctx.db,
      reminder.id,
      { projectId: parseShortcodeFor("project", project.shortcode) },
      ctx.actor,
    );
    await expect(
      editWardrobe(ctx.db, ctx.actor, await request(item, clearReminder)),
    ).rejects.toThrow("tailoring reminder changed in Tasks");
    expect((await readCare())?.reminder).toEqual(reminder);
    expect(
      await getDb(ctx.db)
        .select()
        .from(task)
        .where(eq(task.shortcode, reminder.id)),
    ).toMatchObject([{ projectId: project.id, deletedAt: null }]);
  });

  it("can clear a simple reminder after a Wardrobe reschedule and undo", async () => {
    const { item, reminder, readCare } = await stockWithReminder();
    const saved = await editWardrobe(
      ctx.db,
      ctx.actor,
      await request(item, reschedule),
    );
    await undoWardrobe(ctx.db, ctx.actor, {
      undoToken: saved.undoToken,
      requestId: crypto.randomUUID(),
    });
    expect((await readCare())?.reminder).toEqual(reminder);
    await editWardrobe(ctx.db, ctx.actor, await request(item, clearReminder));
    expect((await readCare())?.reminder).toBeNull();
  });

  it("preserves an undated reminder through care saves and undo and holds changes to the link", async () => {
    const { item, reminder, readCare } = await stockWithReminder();
    await updateTask(ctx.db, reminder.id, { due: null }, ctx.actor);
    const undated = { id: reminder.id, dueDate: null };
    expect((await readCare())?.reminder).toEqual(undated);
    const saved = await editWardrobe(
      ctx.db,
      ctx.actor,
      await request(item, { kind: "fitNotes", notes: "Synthetic sleeve fit" }),
    );
    expect(await readCare()).toMatchObject({
      fitNotes: "Synthetic sleeve fit",
      reminder: undated,
    });
    await undoWardrobe(ctx.db, ctx.actor, {
      undoToken: saved.undoToken,
      requestId: crypto.randomUUID(),
    });
    expect(await readCare()).toMatchObject({
      fitNotes: null,
      reminder: undated,
    });
    for (const change of [
      clearMarkers,
      discardItem,
      clearReminder,
      reschedule,
    ]) {
      await expect(
        editWardrobe(ctx.db, ctx.actor, await request(item, change)),
      ).rejects.toThrow("Review the undated tailoring reminder in Tasks");
    }
    expect((await readCare())?.reminder).toEqual(undated);
  });

  it("holds undo for a legacy removed reminder whose parent is deleted", async () => {
    const { item, reminder, readCare } = await stockWithReminder();
    const cleared = await editWardrobe(
      ctx.db,
      ctx.actor,
      await request(item, clearReminder),
    );
    const parent = await insertFieldsFixture(ctx.db, "task", {
      name: "Synthetic parent task",
      status: "not_started",
      trade: "crafts",
    });
    const client = getDb(ctx.db);
    // Model a receipt written before Wardrobe checked outgoing task references.
    const [tombstone] = await client
      .update(task)
      .set({ parentTaskId: parent.id })
      .where(eq(task.shortcode, reminder.id))
      .returning({ revision: wardrobeRevision(task) });
    const receiptKey = and(
      eq(wardrobeWriteReceipt.userId, ctx.actor.userId),
      eq(wardrobeWriteReceipt.requestId, cleared.undoToken),
    );
    const [receipt] = await client
      .select()
      .from(wardrobeWriteReceipt)
      .where(receiptKey);
    const plan = wardrobeUndoPlan.parse(receipt?.inverse);
    if (!plan.reminder || !tombstone)
      throw new Error("No synthetic reminder receipt.");
    plan.reminder.revision = tombstone.revision;
    await client
      .update(wardrobeWriteReceipt)
      .set({ inverse: plan })
      .where(receiptKey);
    await deleteTasks(
      ctx.db,
      [parseShortcodeFor("task", parent.shortcode)],
      ctx.actor,
    );

    await expect(
      undoWardrobe(ctx.db, ctx.actor, {
        undoToken: cleared.undoToken,
        requestId: crypto.randomUUID(),
      }),
    ).rejects.toThrow("tailoring reminder changed in Tasks");
    expect(await resolveLiveShortcode(ctx.db, reminder.id, "task")).toBeNull();
    expect((await readCare())?.reminder).toBeNull();
  });

  it.each([
    { source: "structured", legacyColor: false },
    { source: "legacy", legacyColor: true },
  ])(
    "keeps the $source main color when splitting to set a secondary color and restores stock on undo",
    async ({ legacyColor }) => {
      const item = await stock(2, legacyColor);
      const separated = await editWardrobe(
        ctx.db,
        ctx.actor,
        await request(item, {
          kind: "correction",
          title: "Synthetic Cardigan",
          secondaryColorFamily: "White",
          separateQuantity: 1,
        }),
      );
      const readStock = (code: string) =>
        getDb(ctx.db)
          .select()
          .from(inventoryEntry)
          .where(
            and(eq(inventoryEntry.shortcode, code), notDeleted(inventoryEntry)),
          );
      expect(await readStock(item.shortcode)).toMatchObject([
        { productId: item.variant.id, amountValue: 1 },
      ]);
      const [newItem] = await readStock(separated.inventoryId);
      expect(newItem?.productId).not.toBe(item.variant.id);
      expect(newItem?.amountValue).toBe(1);
      expect(
        await readWardrobe(ctx.db, ctx.actor, {
          inventoryId: separated.inventoryId,
        }),
      ).toMatchObject({
        items: [{ colorFamily: "Navy", secondaryColorFamily: "White" }],
      });
      expect(
        await readWardrobe(ctx.db, ctx.actor, { inventoryId: item.shortcode }),
      ).toMatchObject({
        items: [{ colorFamily: "Navy", secondaryColorFamily: null }],
      });
      await undoWardrobe(ctx.db, ctx.actor, {
        undoToken: separated.undoToken,
        requestId: crypto.randomUUID(),
      });
      expect(await readStock(item.shortcode)).toMatchObject([
        { productId: item.variant.id, amountValue: 2 },
      ]);
      expect(await readStock(separated.inventoryId)).toEqual([]);
      expect(
        await getDb(ctx.db)
          .select()
          .from(product)
          .where(and(eq(product.id, newItem!.productId), notDeleted(product))),
      ).toEqual([]);
    },
  );

  it("honors a cleared main color and holds a split that would hide the secondary color", async () => {
    const item = await stock(2, true);
    const split = {
      kind: "correction",
      title: "Synthetic Cardigan",
      separateQuantity: 1,
    } as const;
    await expect(
      editWardrobe(
        ctx.db,
        ctx.actor,
        await request(item, {
          ...split,
          colorFamily: null,
          secondaryColorFamily: "White",
        }),
      ),
    ).rejects.toThrow("Choose a main color");

    await editWardrobe(
      ctx.db,
      ctx.actor,
      await request(item, {
        kind: "correction",
        clear: ["colorFamily"],
      }),
    );
    await expect(
      editWardrobe(
        ctx.db,
        ctx.actor,
        await request(item, {
          ...split,
          secondaryColorFamily: "White",
        }),
      ),
    ).rejects.toThrow("Choose a main color");
    expect(
      await readWardrobe(ctx.db, ctx.actor, { inventoryId: item.shortcode }),
    ).toMatchObject({ items: [{ colorFamily: null, quantity: 2 }] });

    const separated = await editWardrobe(
      ctx.db,
      ctx.actor,
      await request(item, {
        ...split,
        clear: ["colorFamily", "secondaryColorFamily"],
      }),
    );
    expect(
      await readWardrobe(ctx.db, ctx.actor, {
        inventoryId: separated.inventoryId,
      }),
    ).toMatchObject({
      items: [{ colorFamily: null, secondaryColorFamily: null }],
    });
  });

  it("holds a split undo when a task starts referencing the separated product", async () => {
    const item = await stock(2);
    const separated = await editWardrobe(
      ctx.db,
      ctx.actor,
      await request(item, {
        kind: "correction",
        title: "Synthetic Coat",
        type: "Coat",
        separateQuantity: 1,
      }),
    );
    const [separate] = await getDb(ctx.db)
      .select()
      .from(inventoryEntry)
      .where(eq(inventoryEntry.shortcode, separated.inventoryId));
    if (!separate)
      throw new Error("No separated stock in the fixture database.");
    const followup = await insertFieldsFixture(ctx.db, "task", {
      name: "Synthetic Follow-up",
      status: "not_started",
      trade: "crafts",
      subjectProductId: separate.productId,
      subjectProductMode: "explicit",
    });
    await expect(
      undoWardrobe(ctx.db, ctx.actor, {
        undoToken: separated.undoToken,
        requestId: crypto.randomUUID(),
      }),
    ).rejects.toThrow("separated product has linked records");
    expect(
      await getDb(ctx.db)
        .select()
        .from(inventoryEntry)
        .where(and(eq(inventoryEntry.id, item.id), notDeleted(inventoryEntry))),
    ).toMatchObject([{ amountValue: 1 }]);
    expect(
      await getDb(ctx.db)
        .select()
        .from(inventoryEntry)
        .where(
          and(eq(inventoryEntry.id, separate.id), notDeleted(inventoryEntry)),
        ),
    ).toMatchObject([{ amountValue: 1 }]);
    expect(
      await getDb(ctx.db)
        .select()
        .from(task)
        .where(and(eq(task.id, followup.id), notDeleted(task))),
    ).toMatchObject([{ subjectProductId: separate.productId }]);
  });
});
