import { inventoryShelfOut } from "@cubby/schemas/inventory-shelf";
import { eq } from "drizzle-orm";
import { buildEntity } from "tooling/factories/build";
import {
  taxonomyId,
  taxonomyShortcode,
} from "tooling/test/product-category-fixtures";
import { TEST_HOME_ID, withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { createExpense } from "~/domains/expense/server/repo/crud";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import {
  unwrapDb,
  withTransaction,
  withTransactionDatabase,
} from "~/server/db/helpers/core";
import { inventoryEntry } from "~/server/db/schema";
import { attachLinks } from "~/server/generic/entity-links/repo/entity-links";
import { drainFixtureDerivedWrites } from "~/server/testing/derived-refresh";
import {
  createImageFixture,
  insertEntityAttachments,
  makeExpenseInput,
} from "~/server/testing/repo.fixtures";

import { insertInventoryEntry } from "./crud";
import {
  emptyInventoryShelfCare,
  saveInventoryShelfCare,
} from "./inventory-shelf-care";
import { readInventoryShelf } from "./inventory-shelf-read";
import {
  editInventoryShelf,
  undoInventoryShelf,
} from "./inventory-shelf-write";

describe("Inventory shelf reads", () => {
  const ctx = withTestDb();
  const wardrobe = (input: Parameters<typeof readInventoryShelf>[2] = {}) =>
    readInventoryShelf(ctx.db, ctx.actor, {
      ...input,
      savedViewId: "wardrobe",
    });

  it("scopes the grid to the viewer and pages before resolving real covers and variant impact", async () => {
    const [member, other, maker, location] = await Promise.all([
      insertFieldsFixture(ctx.db, "ledgerParty", {
        name: "Synthetic Viewer",
        kind: "member",
        userId: ctx.actor.userId,
      }),
      insertFieldsFixture(ctx.db, "ledgerParty", {
        name: "Synthetic Other",
        kind: "guest",
      }),
      insertFieldsFixture(ctx.db, "vendor", { name: "Q.Field" }),
      insertFieldsFixture(ctx.db, "location", {
        name: "Synthetic Wardrobe",
        type: "room",
        parentId: TEST_HOME_ID,
      }),
    ]);
    const category = await insertFieldsFixture(ctx.db, "productCategory", {
      name: "Shirts",
      parentId: taxonomyId("apparel"),
    });
    const products = await Promise.all([
      insertFieldsFixture(ctx.db, "product", {
        name: "A Synthetic Zephyr White Blouse",
        categoryId: category.id,
        color: " navy ",
      }),
      insertFieldsFixture(ctx.db, "product", {
        name: "Z Synthetic Camisole",
        aliases: ["The Voyager Navy Raincoat"],
        model: "X-742",
        categoryId: category.id,
        brandId: maker.id,
        size: "M",
        garmentType: "Spaghetti-strap tank",
        color: "Navy",
        colorFamily: "Black",
        secondaryColorFamily: "White",
      }),
    ]);
    const [firstProduct, variant] = products;
    const photo = await createImageFixture(ctx.db, "synthetic-wardrobe-cover");
    await insertEntityAttachments(ctx.db, {
      entityId: variant.id,
      imageId: photo.id,
    });
    const stock = await withTransactionDatabase(ctx.db, async (db) => {
      const add = (
        productId: typeof variant.id,
        ownerId: typeof member.id | null,
        value: number,
        placement: "stock" | "installed" = "stock",
      ) =>
        insertInventoryEntry(
          db,
          {
            productId,
            locationId: location.id,
            amount: { value, unit: "each" },
            placement,
            ownershipMode: "explicit",
            ownerLedgerPartyId: ownerId,
          },
          ctx.actor,
        );
      await add(firstProduct.id, member.id, 1);
      const target = await add(variant.id, member.id, 3);
      const otherStock = await add(variant.id, other.id, 2);
      await add(firstProduct.id, null, 1);
      const planted = await insertFieldsFixture(db, "product", {
        name: "Synthetic Other Category",
      });
      await add(planted.id, member.id, 1);
      const wall = await insertFieldsFixture(db, "product", {
        name: "Synthetic Installation",
        categoryId: category.id,
      });
      await add(wall.id, member.id, 1, "installed");
      await saveInventoryShelfCare(db, target.id, {
        ...emptyInventoryShelfCare,
        groups: [
          { tags: ["Needs tailoring"], quantity: 1 },
          { tags: ["Needs tailoring", "To discard"], quantity: 1 },
        ],
        notes: "Synthetic fit note",
      });
      return { ...target, otherStock };
    });

    const first = inventoryShelfOut.parse(await wardrobe({ limit: 1 }));
    expect(first).toMatchObject({
      scope: "me",
      count: 2,
      quantity: 4,
      nextOffset: 1,
      items: [
        {
          productId: firstProduct.shortcode,
          cover: null,
          colorway: " navy ",
          colorFamily: "Navy",
          type: "Shirt",
        },
      ],
    });
    expect(
      await wardrobe({
        text: "navy blouse",
        color: "Navy",
        type: "Shirt",
      }),
    ).toMatchObject({
      count: 1,
      quantity: 1,
      facets: {
        colors: expect.arrayContaining([
          expect.objectContaining({ value: "Navy", count: 1, quantity: 1 }),
        ]),
        types: expect.arrayContaining([
          expect.objectContaining({ value: "Shirt", count: 1, quantity: 1 }),
        ]),
      },
      items: [{ productId: firstProduct.shortcode }],
    });
    expect(
      await wardrobe({
        inventoryId: stock.otherStock.shortcode,
      }),
    ).toMatchObject({ count: 0, items: [] });
    expect(
      await wardrobe({
        inventoryId: stock.otherStock.shortcode,
        scope: "all",
      }),
    ).toMatchObject({
      count: 1,
      items: [{ id: stock.otherStock.shortcode, canEdit: false }],
    });
    const second = inventoryShelfOut.parse(
      await wardrobe({ limit: 1, offset: 1 }),
    );
    expect(second).toMatchObject({
      nextOffset: null,
      items: [
        {
          id: stock.shortcode,
          productId: variant.shortcode,
          canEdit: true,
          isPieceStock: true,
          version: expect.any(String),
          owner: { id: member.shortcode },
          category: { id: category.shortcode },
          cover: { id: photo.shortcode, url: photo.url },
          colorway: "Navy",
          colorFamily: "Black",
          secondaryColorFamily: "White",
          type: "Spaghetti-strap tank",
          color: {
            name: "Navy",
            families: ["Black", "White"],
            pattern: "split",
          },
          sharedImpact: {
            otherOwners: [{ id: other.shortcode }],
            otherOwnerQuantity: 2,
          },
          care: {
            groups: expect.arrayContaining([
              { tags: ["Needs tailoring"], quantity: 1 },
              { tags: ["Needs tailoring", "To discard"], quantity: 1 },
            ]),
            notes: "Synthetic fit note",
          },
        },
      ],
    });

    const searched = await wardrobe({
      limit: 1,
      text: "q field m shirt",
      color: "White",
      tag: "Needs tailoring",
    });
    expect(searched).toMatchObject({
      count: 1,
      quantity: 2,
      items: [{ id: stock.shortcode }],
    });
    expect(await wardrobe({ scope: "household" })).toMatchObject({
      count: 1,
      quantity: 1,
      items: [{ productId: firstProduct.shortcode }],
    });

    const [visible] = searched.items;
    if (!visible) throw new Error("The synthetic garment disappeared.");
    const saved = await editInventoryShelf(ctx.db, ctx.actor, {
      inventoryId: visible.id,
      version: visible.version,
      requestId: crypto.randomUUID(),
      change: {
        kind: "correction",
        clear: ["colorFamily", "secondaryColorFamily", "type"],
        confirmShared: true,
      },
    });
    expect(await wardrobe({ text: "qfield" })).toMatchObject({
      items: [
        {
          colorway: "Navy",
          colorFamily: null,
          secondaryColorFamily: null,
          type: null,
        },
      ],
    });
    for (const text of ["navy", "white", "cami", "shirt"]) {
      expect(await wardrobe({ text: `qfield ${text}` })).toMatchObject({
        count: 0,
      });
    }
    for (const text of [
      "the voyager",
      "q field x-742",
      stock.shortcode,
      variant.shortcode,
    ]) {
      expect(await wardrobe({ text })).toMatchObject({
        count: 1,
        items: [{ id: stock.shortcode }],
      });
    }
    for (const text of [
      "voyager navy",
      "voyager raincoat",
      "x-743",
      stock.otherStock.shortcode,
    ]) {
      expect(await wardrobe({ text })).toMatchObject({ count: 0, items: [] });
    }
    await undoInventoryShelf(ctx.db, ctx.actor, {
      undoToken: saved.undoToken,
      requestId: crypto.randomUUID(),
    });
    expect(await wardrobe({ text: "qfield white shirt" })).toMatchObject({
      count: 1,
    });

    const [legacy] = first.items;
    if (!legacy) throw new Error("The synthetic legacy garment disappeared.");
    const readLegacy = (input: Parameters<typeof readInventoryShelf>[2] = {}) =>
      input.text !== undefined || input.color !== undefined
        ? wardrobe({ ...input, text: `zephyr ${input.text ?? ""}` })
        : wardrobe({ inventoryId: legacy.id });
    const addedSecondary = await editInventoryShelf(ctx.db, ctx.actor, {
      inventoryId: legacy.id,
      version: legacy.version,
      requestId: crypto.randomUUID(),
      change: {
        kind: "correction",
        secondaryColorFamily: "White",
        confirmShared: true,
      },
    });
    for (const color of ["Navy", "White"] as const) {
      expect(await readLegacy({ color })).toMatchObject({
        count: 1,
        items: [{ colorFamily: "Navy", secondaryColorFamily: "White" }],
      });
    }
    expect(await readLegacy({ text: "navy white" })).toMatchObject({
      count: 1,
    });
    const clearedSecondary = await editInventoryShelf(ctx.db, ctx.actor, {
      inventoryId: legacy.id,
      version: addedSecondary.version,
      requestId: crypto.randomUUID(),
      change: {
        kind: "correction",
        clear: ["secondaryColorFamily"],
        confirmShared: true,
      },
    });
    expect(await readLegacy({ color: "Navy", text: "navy" })).toMatchObject({
      count: 1,
      items: [{ colorFamily: "Navy", secondaryColorFamily: null }],
    });
    expect(await readLegacy({ color: "White" })).toMatchObject({ count: 0 });
    expect(await readLegacy({ text: "white" })).toMatchObject({ count: 0 });
    await undoInventoryShelf(ctx.db, ctx.actor, {
      undoToken: clearedSecondary.undoToken,
      requestId: crypto.randomUUID(),
    });
    const [withSecondary] = (await readLegacy()).items;
    if (!withSecondary)
      throw new Error("The synthetic legacy garment disappeared.");
    const cleared = await editInventoryShelf(ctx.db, ctx.actor, {
      inventoryId: legacy.id,
      version: withSecondary.version,
      requestId: crypto.randomUUID(),
      change: {
        kind: "correction",
        clear: ["colorFamily", "type"],
        confirmShared: true,
      },
    });
    expect(await readLegacy()).toMatchObject({
      items: [
        {
          colorway: " navy ",
          colorFamily: null,
          secondaryColorFamily: null,
          type: null,
        },
      ],
    });
    expect(await readLegacy({ color: "White" })).toMatchObject({ count: 0 });
    expect(await readLegacy({ text: "navy" })).toMatchObject({ count: 0 });
    expect(await readLegacy({ text: "white" })).toMatchObject({ count: 0 });
    await undoInventoryShelf(ctx.db, ctx.actor, {
      undoToken: cleared.undoToken,
      requestId: crypto.randomUUID(),
    });
    expect(await readLegacy()).toMatchObject({
      items: [
        {
          colorway: " navy ",
          colorFamily: "Navy",
          secondaryColorFamily: "White",
          type: "Shirt",
        },
      ],
    });
  });

  it("uses each saved view's membership, ownership and sort for shared and operational stock", async () => {
    const [member, guest, shelf, unknown, artist, vendor] = await Promise.all([
      insertFieldsFixture(ctx.db, "ledgerParty", {
        name: "Synthetic Reader",
        kind: "member",
        userId: ctx.actor.userId,
      }),
      insertFieldsFixture(ctx.db, "ledgerParty", {
        name: "Synthetic Guest",
        kind: "guest",
      }),
      insertFieldsFixture(ctx.db, "location", {
        name: "Synthetic Shelf",
        type: "room",
        parentId: TEST_HOME_ID,
      }),
      insertFieldsFixture(ctx.db, "location", {
        name: "Unknown",
        type: "room",
        parentId: TEST_HOME_ID,
      }),
      insertFieldsFixture(ctx.db, "artist", { name: "Synthetic Ensemble" }),
      insertFieldsFixture(ctx.db, "vendor", { name: "Synthetic Shop" }),
    ]);
    const bookCategory = await insertFieldsFixture(ctx.db, "productCategory", {
      name: "Synthetic Fiction",
      parentId: taxonomyId("books"),
      inventoryTagPresets: ["Lend"],
    });
    const [book, record, supplies] = await Promise.all([
      insertFieldsFixture(ctx.db, "product", {
        name: "Synthetic Almanac",
        categoryId: bookCategory.id,
        stockTracked: true,
      }),
      insertFieldsFixture(ctx.db, "product", {
        name: "Synthetic Album",
        categoryId: taxonomyId("music"),
        tags: ["Synthetic Compatibility"],
        colorFamily: "Black",
        stockTracked: false,
      }),
      insertFieldsFixture(ctx.db, "product", {
        name: "Synthetic Resin",
        categoryId: taxonomyId("supplies"),
        stockTracked: false,
      }),
    ]);
    const acquisition = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: vendor.id,
      date: "2026-01-01",
    });
    await createExpense(
      ctx.db,
      buildEntity(
        "expense",
        makeExpenseInput({
          name: "Synthetic book acquisition",
          purchaseId: acquisition.shortcode,
          productId: book.shortcode,
          cost: 25,
          beneficiaries: [{ partyId: member.shortcode, weight: 1 }],
        }),
      ),
      ctx.actor,
    );
    await withTransaction(ctx.db, (tx) =>
      attachLinks(tx, "productArtist", [{ from: record.id, to: artist.id }]),
    );
    const entries = await withTransactionDatabase(ctx.db, async (db) => {
      const add = (data: Parameters<typeof insertInventoryEntry>[1]) =>
        insertInventoryEntry(db, data, ctx.actor);
      const books = {
        productId: book.id,
        locationId: shelf.id,
        amount: { value: 3, unit: "each" },
      } as const;
      const inherited = await add({ ...books, ownershipMode: "inherit" });
      const sharedBook = await add({
        ...books,
        ownershipMode: "explicit",
        verifiedAt: new Date("2026-03-01"),
      });
      const guestBook = await add({
        ...books,
        ownershipMode: "explicit",
        ownerLedgerPartyId: guest.id,
      });
      await saveInventoryShelfCare(db, guestBook.id, {
        ...emptyInventoryShelfCare,
        notes: "Synthetic private note",
      });
      const sharedRecord = await add({
        productId: record.id,
        locationId: unknown.id,
        amount: { value: 2, unit: "each" },
        ownershipMode: "explicit",
      });
      const measured = await add({
        productId: supplies.id,
        locationId: unknown.id,
        amount: { value: 2.5, unit: "kg" },
      });
      await add({
        productId: supplies.id,
        locationId: shelf.id,
        amount: { value: 1, unit: "each" },
        placement: "installed",
      });
      await unwrapDb(db)
        .update(inventoryEntry)
        .set({ createdAt: new Date("2026-01-01") })
        .where(eq(inventoryEntry.id, sharedRecord.id));
      await saveInventoryShelfCare(db, sharedBook.id, {
        ...emptyInventoryShelfCare,
        groups: [{ tags: ["Lend"], quantity: 2 }],
      });
      await saveInventoryShelfCare(db, measured.id, {
        ...emptyInventoryShelfCare,
        groups: [{ tags: ["Lend"], quantity: 2.5 }],
      });
      return { inherited, sharedBook, guestBook, sharedRecord, measured };
    });
    await drainFixtureDerivedWrites(ctx.db);
    const read = (input: Parameters<typeof readInventoryShelf>[2]) =>
      readInventoryShelf(ctx.db, ctx.actor, input);
    const ids = async (savedViewId: string) =>
      (await read({ savedViewId })).items.map(({ id }) => id);

    const books = await read({ savedViewId: "books" });
    expect(await ids("wardrobe")).toEqual([]);
    expect(books.items.map(({ id }) => id)).toEqual(
      expect.arrayContaining([
        entries.inherited.shortcode,
        entries.sharedBook.shortcode,
      ]),
    );
    expect(books).toMatchObject({
      scope: "mineAndShared",
      count: 2,
    });
    expect(
      await read({
        savedViewId: "books",
        category: taxonomyShortcode("books"),
        tag: "Lend",
      }),
    ).toMatchObject({
      count: 1,
      quantity: 2,
      items: [
        {
          id: entries.sharedBook.shortcode,
          canEdit: true,
          tagPresets: expect.arrayContaining(["Lend"]),
        },
      ],
    });
    expect(
      await read({
        savedViewId: "records",
        text: "synthetic ensemble compatibility",
      }),
    ).toMatchObject({
      count: 1,
      items: [
        {
          id: entries.sharedRecord.shortcode,
          colorFamily: "Black",
          isApparel: false,
          canEdit: true,
          artists: ["Synthetic Ensemble"],
          productTags: ["Synthetic Compatibility"],
        },
      ],
    });
    expect(
      await read({ inventoryId: entries.guestBook.shortcode }),
    ).toMatchObject({
      items: [{ canEdit: false, care: { notes: null, reminders: [] } }],
    });
    expect(await ids("my-stuff")).toEqual([entries.inherited.shortcode]);
    const visible = (await read({})).items;
    expect(
      visible
        .filter((item) => item.ownershipEvidenceFingerprint)
        .map((item) => item.id),
    ).toEqual([entries.inherited.shortcode]);
    expect(await ids("unconfirmed-owner")).toEqual([
      entries.inherited.shortcode,
    ]);
    expect(await ids("needs-a-home")).toEqual([
      entries.measured.shortcode,
      entries.sharedRecord.shortcode,
    ]);
    expect(await ids("owner-unknown")).toEqual([entries.measured.shortcode]);
    expect(await ids("never-verified")).toEqual(
      expect.arrayContaining([entries.inherited.shortcode]),
    );
    expect(await ids("never-verified")).not.toContain(
      entries.sharedBook.shortcode,
    );
    expect(await ids("never-verified")).not.toContain(
      entries.measured.shortcode,
    );
    expect(await read({})).toMatchObject({ scope: "all", count: 5 });
    const all = inventoryShelfOut.parse(await read({ tag: "Lend" }));
    expect(all).toMatchObject({
      scope: "all",
      count: 2,
      quantity: 0,
      items: expect.arrayContaining([
        expect.objectContaining({
          id: entries.measured.shortcode,
          unit: "kg",
          canEdit: false,
          isPieceStock: false,
          quantity: 2.5,
        }),
      ]),
    });
    expect(
      await read({
        savedViewId: "books",
        inventoryId: entries.sharedRecord.shortcode,
        tag: "Lend",
        text: "missing",
        offset: 10,
      }),
    ).toMatchObject({
      count: 1,
      items: [{ id: entries.sharedRecord.shortcode }],
    });
    expect(
      await read({
        savedViewId: "books",
        inventoryId: entries.measured.shortcode,
      }),
    ).toMatchObject({ count: 0, items: [] });
  });
});
