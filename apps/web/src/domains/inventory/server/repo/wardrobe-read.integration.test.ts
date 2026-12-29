import { wardrobeOut } from "@cubby/schemas/wardrobe";
import { taxonomyId } from "tooling/test/product-category-fixtures";
import { TEST_HOME_ID, withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { withTransactionDatabase } from "~/server/db/helpers/core";
import {
  createImageFixture,
  insertEntityAttachments,
} from "~/server/testing/repo.fixtures";

import { insertInventoryEntry } from "./crud";
import { emptyWardrobeCare, saveWardrobeCare } from "./wardrobe-care";
import { readWardrobe } from "./wardrobe-read";
import { editWardrobe, undoWardrobe } from "./wardrobe-write";

describe("Wardrobe collection", () => {
  const ctx = withTestDb();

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
        name: "A Synthetic White Blouse",
        categoryId: category.id,
        color: " navy ",
      }),
      insertFieldsFixture(ctx.db, "product", {
        name: "Z Synthetic Camisole",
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
      await saveWardrobeCare(db, target.id, {
        ...emptyWardrobeCare,
        tailoringCount: 2,
        discardCount: 1,
        bothCount: 1,
        fitNotes: "Synthetic fit note",
      });
      return { ...target, otherStock };
    });

    const first = wardrobeOut.parse(
      await readWardrobe(ctx.db, ctx.actor, { limit: 1 }),
    );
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
      await readWardrobe(ctx.db, ctx.actor, {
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
      await readWardrobe(ctx.db, ctx.actor, {
        inventoryId: stock.otherStock.shortcode,
      }),
    ).toMatchObject({ count: 0, items: [] });
    expect(
      await readWardrobe(ctx.db, ctx.actor, {
        inventoryId: stock.otherStock.shortcode,
        scope: "all",
      }),
    ).toMatchObject({
      count: 1,
      items: [{ id: stock.otherStock.shortcode, canEdit: false }],
    });
    const second = wardrobeOut.parse(
      await readWardrobe(ctx.db, ctx.actor, { limit: 1, offset: 1 }),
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
          colorSwatchHex: expect.stringMatching(/^#[\da-f]{6}$/i),
          sharedImpact: {
            otherOwners: [{ id: other.shortcode }],
            otherOwnerQuantity: 2,
          },
          care: {
            tailoringCount: 2,
            discardCount: 1,
            bothCount: 1,
            fitNotes: "Synthetic fit note",
          },
        },
      ],
    });

    const searched = await readWardrobe(ctx.db, ctx.actor, {
      limit: 1,
      text: "q field m shirt",
      color: "White",
      action: "tailoring",
    });
    expect(searched).toMatchObject({
      count: 1,
      quantity: 2,
      items: [{ id: stock.shortcode }],
    });
    expect(
      await readWardrobe(ctx.db, ctx.actor, { scope: "household" }),
    ).toMatchObject({
      count: 1,
      quantity: 1,
      items: [{ productId: firstProduct.shortcode }],
    });

    const [visible] = searched.items;
    if (!visible) throw new Error("The synthetic garment disappeared.");
    const saved = await editWardrobe(ctx.db, ctx.actor, {
      inventoryId: visible.id,
      version: visible.version,
      requestId: crypto.randomUUID(),
      change: {
        kind: "correction",
        clear: ["colorFamily", "secondaryColorFamily", "type"],
        confirmShared: true,
      },
    });
    expect(
      await readWardrobe(ctx.db, ctx.actor, { text: "qfield" }),
    ).toMatchObject({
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
      expect(
        await readWardrobe(ctx.db, ctx.actor, { text: `qfield ${text}` }),
      ).toMatchObject({ count: 0 });
    }
    await undoWardrobe(ctx.db, ctx.actor, {
      undoToken: saved.undoToken,
      requestId: crypto.randomUUID(),
    });
    expect(
      await readWardrobe(ctx.db, ctx.actor, { text: "qfield white shirt" }),
    ).toMatchObject({ count: 1 });

    const [legacy] = first.items;
    if (!legacy) throw new Error("The synthetic legacy garment disappeared.");
    const readLegacy = (input: Parameters<typeof readWardrobe>[2] = {}) =>
      readWardrobe(ctx.db, ctx.actor, { ...input, inventoryId: legacy.id });
    const addedSecondary = await editWardrobe(ctx.db, ctx.actor, {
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
    const clearedSecondary = await editWardrobe(ctx.db, ctx.actor, {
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
    await undoWardrobe(ctx.db, ctx.actor, {
      undoToken: clearedSecondary.undoToken,
      requestId: crypto.randomUUID(),
    });
    const [withSecondary] = (await readLegacy()).items;
    if (!withSecondary)
      throw new Error("The synthetic legacy garment disappeared.");
    const cleared = await editWardrobe(ctx.db, ctx.actor, {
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
    await undoWardrobe(ctx.db, ctx.actor, {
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
});
