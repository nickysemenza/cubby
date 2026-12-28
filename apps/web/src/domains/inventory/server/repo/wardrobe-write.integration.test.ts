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
import { loadWardrobeCare } from "./wardrobe-care";
import { editWardrobe, undoWardrobe } from "./wardrobe-write";
import { loadWardrobeVersions } from "./wardrobe-write-state";

describe("Wardrobe writes", () => {
  const ctx = withTestDb();

  async function stock(quantity: number) {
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
      color: "Evening Indigo",
      colorFamily: "Navy",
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

  it("retries a full discard once and restores the original stock and tailoring task", async () => {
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
          .where(eq(task.shortcode, before!.reminder!.id))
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

  it("splits an evidence-free stock slot and restores its original quantity on undo", async () => {
    const item = await stock(2);
    const separated = await editWardrobe(
      ctx.db,
      ctx.actor,
      await request(item, {
        kind: "correction",
        title: "Synthetic Cardigan",
        type: "Cardigan",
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
