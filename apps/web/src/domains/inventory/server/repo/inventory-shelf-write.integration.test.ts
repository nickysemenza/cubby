import { buildActorContext } from "@cubby/schemas/context";
import {
  parseShortcodeFor,
  type InventoryId,
} from "@cubby/schemas/identifiers";
import type { EditInventoryShelfInput } from "@cubby/schemas/inventory-shelf";
import type { InventoryTagGroup } from "@cubby/schemas/inventory-tags";
import { testUserId } from "@cubby/schemas/testing";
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
import { resolveLiveShortcode } from "~/server/generic/shortcode/repo/shortcode-resolver";
import {
  createLocationFixture,
  makeLocationInput,
} from "~/server/testing/repo.fixtures";

import { insertInventoryEntry } from "./crud";
import { loadInventoryShelfCare } from "./inventory-shelf-care";
import { readInventoryShelf } from "./inventory-shelf-read";
import {
  editInventoryShelf,
  undoInventoryShelf,
} from "./inventory-shelf-write";
import {
  loadInventoryShelfReminderLinks,
  loadInventoryShelfVersions,
} from "./inventory-shelf-write-state";

describe("Inventory shelf writes", () => {
  const ctx = withTestDb();

  async function stock(
    quantity: number,
    {
      legacyColor = false,
      isApparel = true,
      shared = false,
      unit = "each",
    } = {},
  ) {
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
      name: isApparel ? "Synthetic Apparel" : "Synthetic Collection",
      parentId: isApparel ? apparel.id : null,
    });
    const variant = await insertFieldsFixture(ctx.db, "product", {
      name: isApparel ? "Synthetic Pullover" : "Synthetic Supply",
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
        amount: { value: quantity, unit },
        ownershipMode: "explicit",
        ownerLedgerPartyId: shared ? null : owner.id,
      },
      ctx.actor,
    );
    return {
      ...item,
      variant,
      fixtureOwnerId: owner.id,
      locationId: location.entityId,
      shortcode: parseShortcodeFor("inventory", item.shortcode),
    };
  }

  async function request(
    item: {
      id: InventoryId;
      shortcode: EditInventoryShelfInput["inventoryId"];
    },
    change: EditInventoryShelfInput["change"],
  ) {
    const version = (await loadInventoryShelfVersions(ctx.db, [item.id])).get(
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

    await expect(editInventoryShelf(ctx.db, ctx.actor, stale)).rejects.toThrow(
      "Inventory changed",
    );
    const unconfirmed = await request(item, {
      kind: "correction",
      clear: ["colorFamily"],
    });
    await expect(
      editInventoryShelf(ctx.db, ctx.actor, unconfirmed),
    ).rejects.toThrow("confirm the shared change");
    const confirmed = await request(item, {
      kind: "correction",
      clear: ["colorFamily"],
      confirmShared: true,
    });
    await expect(
      editInventoryShelf(ctx.db, buildActorContext(otherUser), confirmed),
    ).rejects.toThrow("Only the owner");
    await expect(
      editInventoryShelf(
        ctx.db,
        buildActorContext(otherUser),
        await request(item, {
          kind: "tags",
          groups: [{ quantity: 1, tags: ["Inspect"] }],
        }),
      ),
    ).rejects.toThrow("Only the owner");
    const saved = await editInventoryShelf(ctx.db, ctx.actor, confirmed);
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
    await undoInventoryShelf(ctx.db, ctx.actor, {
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
    const saved = await editInventoryShelf(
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
      undoInventoryShelf(ctx.db, ctx.actor, {
        undoToken: saved.undoToken,
        requestId: crypto.randomUUID(),
      }),
    ).rejects.toThrow("Inventory changed");
  });

  const tailoring = "Needs tailoring";
  const toDiscard = "To discard";
  type Stock = Awaited<ReturnType<typeof stock>>;
  type Change = EditInventoryShelfInput["change"];

  const tags = (...groups: InventoryTagGroup[]): Change => ({
    kind: "tags",
    groups,
  });
  const reminder = (tag: string, dueDate: string | null): Change => ({
    kind: "reminder",
    tag,
    dueDate,
  });
  const discardItem = {
    kind: "discard",
    quantity: 1,
    confirmed: true,
  } as const;
  const edit = async (item: Stock, change: Change, actor = ctx.actor) =>
    editInventoryShelf(ctx.db, actor, await request(item, change));
  const undo = (undoToken: string, actor = ctx.actor) =>
    undoInventoryShelf(ctx.db, actor, {
      undoToken,
      requestId: crypto.randomUUID(),
    });
  const readCare = async (item: Stock) =>
    (await loadInventoryShelfCare(ctx.db, [item.id])).get(item.id);
  const readTask = async (code: string) => {
    const [row] = await getDb(ctx.db)
      .select()
      .from(task)
      .where(eq(task.shortcode, code));
    return row;
  };

  async function stockWithReminder() {
    const item = await stock(1);
    await edit(item, tags({ quantity: 1, tags: [tailoring, toDiscard] }));
    await edit(item, reminder(tailoring, "2030-01-02"));
    const [linked] = (await readCare(item))?.reminders ?? [];
    if (!linked) throw new Error("No synthetic reminder.");
    return { item, linked };
  }

  it("preserves the original undo after setting a reminder to its saved date again", async () => {
    const item = await stock(1);
    await edit(item, tags({ quantity: 1, tags: [tailoring] }));
    const change = reminder(tailoring, "2030-01-02");
    const original = await edit(item, change);
    const repeatedRequest = await request(item, change);
    const repeated = await editInventoryShelf(
      ctx.db,
      ctx.actor,
      repeatedRequest,
    );

    expect(repeated.version).toBe(original.version);
    expect(
      await editInventoryShelf(ctx.db, ctx.actor, repeatedRequest),
    ).toEqual(repeated);
    expect(await undo(repeated.undoToken)).toMatchObject({
      version: original.version,
    });
    expect((await readCare(item))?.reminders).toHaveLength(1);
    await undo(original.undoToken);
    expect((await readCare(item))?.reminders).toEqual([]);
  });

  it("keeps one task per tag and only detaches it when the last tagged piece is cleared", async () => {
    const item = await stock(3);
    const groups = [
      { quantity: 1, tags: [tailoring, toDiscard] },
      { quantity: 1, tags: [tailoring] },
    ];
    await edit(item, tags(...groups));
    await expect(edit(item, reminder("Inspect", "2030-01-02"))).rejects.toThrow(
      "Apply this tag",
    );
    await edit(item, reminder(tailoring, "2030-01-02"));
    await edit(item, reminder(toDiscard, "2030-01-03"));
    const first = await readCare(item);
    await edit(item, reminder(tailoring, "2030-01-02"));
    expect(await readCare(item)).toEqual(first);
    const linked = first?.reminders.find(({ tag }) => tag === tailoring);
    if (!linked) throw new Error("No synthetic tailoring reminder.");

    await edit(item, tags(groups[0]!));
    expect((await readCare(item))?.reminders).toEqual(first?.reminders);

    await updateTask(ctx.db, linked.id, { status: "done" }, ctx.actor);
    expect(await readCare(item)).toMatchObject({
      groups: [groups[0]],
      reminders: expect.arrayContaining([{ ...linked, done: true }]),
    });
    const completed = await readTask(linked.id);
    const cleared = await edit(item, tags({ quantity: 1, tags: [toDiscard] }));
    expect((await readCare(item))?.reminders).toEqual(
      first?.reminders.filter(({ tag }) => tag === toDiscard),
    );
    expect(await readTask(linked.id)).toEqual(completed);
    await undo(cleared.undoToken);
    expect((await readCare(item))?.reminders).toEqual(
      expect.arrayContaining([{ ...linked, done: true }]),
    );
    expect(await readTask(linked.id)).toEqual(completed);
  });

  it("retries a full discard once and restores stock and its links without writing the task", async () => {
    const { item, linked } = await stockWithReminder();
    const before = await readCare(item);
    const taskBefore = await readTask(linked.id);
    const countExits = () =>
      getDb(ctx.db)
        .select()
        .from(expense)
        .where(
          and(eq(expense.productId, item.variant.id), notDeleted(expense)),
        );
    await expect(edit(item, { ...discardItem, quantity: 2 })).rejects.toThrow(
      "number of pieces",
    );
    expect(await countExits()).toEqual([]);
    expect(await readCare(item)).toEqual(before);

    const input = await request(item, discardItem);
    const [saved, retry] = await Promise.all([
      editInventoryShelf(ctx.db, ctx.actor, input),
      editInventoryShelf(ctx.db, ctx.actor, input),
    ]);
    expect(retry).toEqual(saved);
    await expect(
      editInventoryShelf(ctx.db, ctx.actor, {
        ...input,
        change: { ...discardItem, quantity: 2 },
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
    expect(await readCare(item)).toBeUndefined();
    expect(await readTask(linked.id)).toEqual(taskBefore);

    const undoRequest = {
      undoToken: saved.undoToken,
      requestId: crypto.randomUUID(),
    };
    const undone = await undoInventoryShelf(ctx.db, ctx.actor, undoRequest);
    expect(await undoInventoryShelf(ctx.db, ctx.actor, undoRequest)).toEqual(
      undone,
    );
    expect(await countExits()).toEqual([]);
    expect(
      await resolveLiveShortcode(ctx.db, item.shortcode, "inventory"),
    ).toBe(item.id);
    expect(await readCare(item)).toEqual(before);
    expect(await readTask(linked.id)).toEqual(taskBefore);
  });

  it("applies partial discard to the tagged quantity once", async () => {
    const item = await stock(3);
    await edit(item, tags({ quantity: 3, tags: [toDiscard] }));
    const saved = await edit(item, discardItem);
    expect(await readCare(item)).toMatchObject({
      groups: [{ quantity: 2, tags: [toDiscard] }],
    });
    await undo(saved.undoToken);
    expect(await readCare(item)).toMatchObject({
      groups: [{ quantity: 3, tags: [toDiscard] }],
    });
  });

  it("revision-fences undo even after removal of the link", async () => {
    const { item, linked } = await stockWithReminder();
    const saved = await edit(item, reminder(tailoring, null));
    await updateTask(ctx.db, linked.id, { status: "done" }, ctx.actor);
    await expect(undo(saved.undoToken)).rejects.toThrow("Inventory changed");
    expect(await readCare(item)).toMatchObject({ reminders: [] });
    expect(await readTask(linked.id)).toMatchObject({
      status: "done",
      deletedAt: null,
    });
  });

  it("preserves archived reminders until their link is cleared and restores them through undo", async () => {
    const { item, linked } = await stockWithReminder();
    await deleteTasks(ctx.db, [linked.id], ctx.actor);
    const archived = await readTask(linked.id);
    const links = () => loadInventoryShelfReminderLinks(ctx.db, [item.id]);
    const original = [
      { tag: tailoring, code: linked.id, deletedAt: expect.any(Date) },
    ];
    expect(await links()).toMatchObject(original);

    const note = await edit(item, { kind: "notes", notes: "Synthetic note" });
    await undo(note.undoToken);
    expect(await links()).toMatchObject(original);
    await expect(edit(item, reminder(tailoring, "2030-01-10"))).rejects.toThrow(
      "archived reminder",
    );

    for (const change of [
      tags({ quantity: 1, tags: [toDiscard] }),
      reminder(tailoring, null),
      discardItem,
    ]) {
      const removed = await edit(item, change);
      expect(await links()).toEqual([]);
      await undo(removed.undoToken);
      expect(await links()).toMatchObject(original);
      expect(await readTask(linked.id)).toEqual(archived);
    }
  });

  it("preserves an undated task through note edits, clear, and undo", async () => {
    const { item, linked } = await stockWithReminder();
    await updateTask(ctx.db, linked.id, { due: null }, ctx.actor);
    const undated = await readTask(linked.id);
    const { undoToken } = await edit(item, {
      kind: "notes",
      notes: "Synthetic stock note",
    });
    expect(await readCare(item)).toMatchObject({
      notes: "Synthetic stock note",
      reminders: [{ ...linked, dueDate: null }],
    });
    await undo(undoToken);
    expect(await readCare(item)).toMatchObject({ notes: null });
    const cleared = await edit(item, reminder(tailoring, null));
    expect((await readCare(item))?.reminders).toEqual([]);
    await undo(cleared.undoToken);
    expect(await readCare(item)).toMatchObject({
      reminders: [{ ...linked, dueDate: null }],
    });
    expect(await readTask(linked.id)).toEqual(undated);
  });

  it("reschedules a shelf-written task and fences independent changes", async () => {
    const { item, linked } = await stockWithReminder();
    const rescheduled = await edit(item, reminder(tailoring, "2030-01-03"));
    expect(await readTask(linked.id)).toMatchObject({ dueDate: "2030-01-03" });
    await undo(rescheduled.undoToken);
    expect(await readTask(linked.id)).toMatchObject({
      dueDate: linked.dueDate,
    });
    await edit(item, reminder(tailoring, "2030-01-04"));
    await updateTask(
      ctx.db,
      linked.id,
      { due: { start: "2030-01-10", end: null } },
      ctx.actor,
    );
    await expect(edit(item, reminder(tailoring, "2030-01-11"))).rejects.toThrow(
      "The reminder changed in Tasks",
    );
    const independent = await readTask(linked.id);
    const unlinked = await edit(item, reminder(tailoring, null));
    await undo(unlinked.undoToken);
    expect(await readTask(linked.id)).toEqual(independent);
  });

  it("holds undo of reminder creation when a new task depends on it", async () => {
    const item = await stock(1);
    await edit(item, tags({ quantity: 1, tags: [tailoring] }));
    const saved = await edit(item, reminder(tailoring, "2030-01-02"));
    const [linked] = (await readCare(item))?.reminders ?? [];
    if (!linked) throw new Error("No synthetic reminder.");
    await insertFieldsFixture(ctx.db, "task", {
      name: "Synthetic child",
      status: "not_started",
      parentTaskId: await resolveLiveShortcode(ctx.db, linked.id, "task"),
    });
    await expect(undo(saved.undoToken)).rejects.toThrow(
      "reminder has linked work",
    );
    expect((await readCare(item))?.reminders).toEqual([linked]);
    expect(await readTask(linked.id)).toMatchObject({ deletedAt: null });
  });

  it("lets members edit and undo tags, notes and links on shared stock, with tasks assigned individually", async () => {
    const item = await stock(1, { isApparel: false, shared: true });
    const notes = await edit(item, {
      kind: "notes",
      notes: "Synthetic household note",
    });
    await undo(notes.undoToken);
    expect(await readCare(item)).toBeUndefined();
    await edit(item, tags({ quantity: 1, tags: ["Inspect"] }));
    const created = await edit(item, reminder("Inspect", "2030-01-02"));
    const [linked] = (await readCare(item))?.reminders ?? [];
    if (!linked) throw new Error("No synthetic reminder.");
    await undo(created.undoToken);
    expect(await loadInventoryShelfReminderLinks(ctx.db, [item.id])).toEqual(
      [],
    );
    expect(await readTask(linked.id)).toMatchObject({
      deletedAt: expect.any(Date),
    });
    await edit(item, reminder("Inspect", "2030-01-03"));
    const [replacement] = (await readCare(item))?.reminders ?? [];
    if (!replacement) throw new Error("No synthetic replacement reminder.");

    const otherUser = testUserId("synthetic-shared-reminder-member");
    await getDb(ctx.db).insert(user).values({
      id: otherUser,
      name: "Synthetic Member",
      email: "shared-reminder-member@example.test",
    });
    await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic Member",
      kind: "member",
      userId: otherUser,
    });
    const otherActor = buildActorContext(otherUser);
    await expect(
      edit(item, reminder("Inspect", "2030-01-04"), otherActor),
    ).rejects.toThrow("The reminder changed in Tasks");
    const sharedTask = await readTask(replacement.id);
    expect(sharedTask).toMatchObject({ assigneeId: item.fixtureOwnerId });
    const cleared = await edit(item, tags(), otherActor);
    await undo(cleared.undoToken, otherActor);
    expect((await readCare(item))?.reminders).toEqual([replacement]);
    expect(await readTask(replacement.id)).toEqual(sharedTask);
    await expect(edit(item, discardItem)).rejects.toThrow("Only the owner");
    await expect(
      edit(item, { kind: "correction", title: "Replacement" }),
    ).rejects.toThrow("Only the owner");
  });

  it("allows whole-entry tags and color corrections on measured non-apparel stock", async () => {
    const item = await stock(2.5, { isApparel: false, unit: "g" });
    await expect(
      edit(item, tags({ quantity: 1, tags: ["Inspect"] })),
    ).rejects.toThrow("must apply to the whole entry");
    const tagged = await edit(item, tags({ quantity: 2.5, tags: ["Inspect"] }));
    expect(await readCare(item)).toMatchObject({
      groups: [{ quantity: 2.5, tags: ["Inspect"] }],
    });
    await undo(tagged.undoToken);
    await expect(
      edit(item, { kind: "correction", type: "Coat" }),
    ).rejects.toThrow("require clothing stock");
    const corrected = await edit(item, {
      kind: "correction",
      colorFamily: "Red",
    });
    const read = () =>
      getDb(ctx.db)
        .select({ colorFamily: product.colorFamily })
        .from(product)
        .where(eq(product.id, item.variant.id));
    expect(await read()).toEqual([{ colorFamily: "Red" }]);
    await undo(corrected.undoToken);
    expect(await read()).toEqual([{ colorFamily: item.variant.colorFamily }]);
  });

  it.each([
    { source: "structured", legacyColor: false },
    { source: "legacy", legacyColor: true },
  ])(
    "keeps the $source main color when splitting to set a secondary color and restores stock on undo",
    async ({ legacyColor }) => {
      const item = await stock(2, { legacyColor });
      const separated = await editInventoryShelf(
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
        await readInventoryShelf(ctx.db, ctx.actor, {
          savedViewId: "wardrobe",
          inventoryId: separated.inventoryId,
        }),
      ).toMatchObject({
        items: [{ colorFamily: "Navy", secondaryColorFamily: "White" }],
      });
      expect(
        await readInventoryShelf(ctx.db, ctx.actor, {
          savedViewId: "wardrobe",
          inventoryId: item.shortcode,
        }),
      ).toMatchObject({
        items: [{ colorFamily: "Navy", secondaryColorFamily: null }],
      });
      await undoInventoryShelf(ctx.db, ctx.actor, {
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
    const item = await stock(2, { legacyColor: true });
    const split = {
      kind: "correction",
      title: "Synthetic Cardigan",
      separateQuantity: 1,
    } as const;
    await expect(
      editInventoryShelf(
        ctx.db,
        ctx.actor,
        await request(item, {
          ...split,
          colorFamily: null,
          secondaryColorFamily: "White",
        }),
      ),
    ).rejects.toThrow("Choose a main color");

    await editInventoryShelf(
      ctx.db,
      ctx.actor,
      await request(item, {
        kind: "correction",
        clear: ["colorFamily"],
      }),
    );
    await expect(
      editInventoryShelf(
        ctx.db,
        ctx.actor,
        await request(item, {
          ...split,
          secondaryColorFamily: "White",
        }),
      ),
    ).rejects.toThrow("Choose a main color");
    expect(
      await readInventoryShelf(ctx.db, ctx.actor, {
        savedViewId: "wardrobe",
        inventoryId: item.shortcode,
      }),
    ).toMatchObject({ items: [{ colorFamily: null, quantity: 2 }] });

    const separated = await editInventoryShelf(
      ctx.db,
      ctx.actor,
      await request(item, {
        ...split,
        clear: ["colorFamily", "secondaryColorFamily"],
      }),
    );
    expect(
      await readInventoryShelf(ctx.db, ctx.actor, {
        savedViewId: "wardrobe",
        inventoryId: separated.inventoryId,
      }),
    ).toMatchObject({
      items: [{ colorFamily: null, secondaryColorFamily: null }],
    });
  });

  it("holds a split undo when a task starts referencing the separated product", async () => {
    const item = await stock(2);
    const separated = await editInventoryShelf(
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
      undoInventoryShelf(ctx.db, ctx.actor, {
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
