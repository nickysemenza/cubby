import { buildActorContext } from "@cubby/schemas/context";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { testUserId } from "@cubby/schemas/testing";
import {
  deleteWardrobeLookInput,
  saveWardrobeLookInput,
  styleWardrobeInput,
} from "@cubby/schemas/wardrobe";
import { and, eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it, vi } from "vite-plus/test";

import { markImageUploadedWorkflow } from "~/domains/image/server/operations/image.server";
import {
  createPendingImageRecord,
  deleteImages,
} from "~/domains/image/server/repo/image";
import { mergeLedgerParties } from "~/domains/ledger-party/server/repo/ledger-party";
import { setMemberLoginParty } from "~/domains/ledger-party/server/repo/member-login-write";
import { updateProduct } from "~/domains/product/server/repo/crud";
import { mergeProducts } from "~/domains/product/server/repo/merge";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { image, inventorySet, productCategory, user } from "~/server/db/schema";
import { entityKernelContextSchema } from "~/server/entity-kernel/adapter";
import {
  entityCommandSchema,
  entityMcpListCommandSchema,
} from "~/server/entity-kernel/contracts";
import { executeEntity } from "~/server/entity-kernel/execute";
import { readEntityGraph } from "~/server/generic/entity-graph/repo/entity-graph";
import {
  setEntityCoverPreference,
  setEntityImageHidden,
  setImageSubjectAssociations,
} from "~/server/generic/entity-links/repo/entity-media";
import {
  createLocationFixture,
  makeLocationInput,
} from "~/server/testing/repo.fixtures";
import { createTestRequestContext } from "~/server/testing/request-context";
import {
  ONE_PIXEL_PNG,
  stubStagedUploadStorage,
} from "~/server/testing/staged-upload.fixtures";

import {
  previewWardrobeStyle,
  styleWardrobe,
} from "../operations/wardrobe-style";
import type { generateWardrobeStyles } from "../operations/wardrobe-styling";
import { insertInventoryEntry, updateInventoryEntry } from "./crud";
import {
  emptyInventoryShelfCare,
  saveInventoryShelfCare,
} from "./inventory-shelf-care";
import { readWardrobe, readWardrobeLooks } from "./wardrobe-read";
import {
  deleteWardrobeLook,
  saveWardrobeLook,
  undoWardrobe,
} from "./wardrobe-write";

describe("authored wardrobe looks and styling", () => {
  const ctx = withTestDb();

  async function closet(color = "Indigo") {
    const db = getDb(ctx.db);
    const other = buildActorContext(testUserId("synthetic-look-second"));
    await db.insert(user).values({
      id: other.userId,
      name: "Synthetic Second",
      email: "look-second@example.test",
    });
    const firstMember = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic First",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const secondMember = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic Second",
      kind: "member",
      userId: other.userId,
    });
    const [apparel] = await db
      .select({ id: productCategory.id })
      .from(productCategory)
      .where(
        and(
          eq(productCategory.feature, "apparel"),
          notDeleted(productCategory),
        ),
      );
    if (!apparel) throw new Error("Apparel fixture is missing.");
    const location = await createLocationFixture(
      ctx.db,
      makeLocationInput({ name: "Synthetic Look Shelf" }),
      ctx.actor,
    );
    const brand = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Maker",
    });
    const put = (
      productId: typeof shirt.id,
      owner = firstMember.id,
      value = 1,
    ) =>
      insertInventoryEntry(
        ctx.db,
        {
          productId,
          locationId: location.entityId,
          amount: { unit: "each", value },
          ownershipMode: "explicit",
          ownerLedgerPartyId: owner,
        },
        ctx.actor,
      );
    const variant = (name: string) =>
      insertFieldsFixture(ctx.db, "product", {
        name: `Synthetic ${name}`,
        categoryId: apparel.id,
        brandId: brand.id,
        garmentType: "Shirt",
        fit: "Relaxed",
        color,
      });
    const shirt = await variant("Shirt");
    const coat = await variant("Coat");
    const otherShirt = await variant("Other Shirt");
    const stock = await put(shirt.id, firstMember.id, 2);
    await put(coat.id);
    await put(otherShirt.id, secondMember.id);
    return {
      firstMember,
      secondMember,
      other,
      shirt,
      coat,
      otherShirt,
      stock,
      put,
      apparel,
    };
  }

  it("returns the member's own stock in primary color order and searches its place", async () => {
    const { apparel, put, other, otherShirt } = await closet("Blue");
    const [striped, unknown] = await Promise.all([
      insertFieldsFixture(ctx.db, "product", {
        name: "Synthetic Striped Sweater",
        categoryId: apparel.id,
        size: "M",
        color: "Black and White",
        colorFamily: "Black",
        secondaryColorFamily: "White",
      }),
      insertFieldsFixture(ctx.db, "product", {
        name: "Synthetic Unclassified Garment",
        categoryId: apparel.id,
      }),
    ]);
    const [stripedStock, unknownStock] = await Promise.all([
      put(striped.id),
      put(unknown.id),
    ]);
    const wardrobe = await readWardrobe(ctx.db, ctx.actor, {});
    expect(wardrobe.items.map(({ name, color }) => [name, color])).toEqual([
      ["Synthetic Striped Sweater", "Black"],
      ["Synthetic Coat", "Blue"],
      ["Synthetic Shirt", "Blue"],
      ["Synthetic Unclassified Garment", null],
    ]);
    expect(wardrobe.colors.map(({ value, count }) => [value, count])).toEqual([
      ["Black", 1],
      ["Blue", 2],
      ["none", 1],
    ]);
    const firstPage = await readWardrobe(ctx.db, ctx.actor, { pageSize: 2 });
    expect(firstPage.nextCursor).toBeTruthy();
    const secondPage = await readWardrobe(ctx.db, ctx.actor, {
      pageSize: 2,
      cursor: firstPage.nextCursor ?? undefined,
    });
    expect([...firstPage.items, ...secondPage.items]).toEqual(wardrobe.items);
    expect(secondPage.nextCursor).toBeNull();
    expect(
      (
        await readWardrobe(ctx.db, ctx.actor, {
          q: "shelf striped",
          color: "Black",
        })
      ).items,
    ).toEqual([
      expect.objectContaining({
        id: stripedStock.shortcode,
        size: "M",
        place: "Synthetic Look Shelf",
        photoUrl: null,
      }),
    ]);
    expect(
      (await readWardrobe(ctx.db, ctx.actor, { color: "White" })).items,
    ).toEqual([]);
    expect(
      (await readWardrobe(ctx.db, ctx.actor, { color: "none" })).items[0]?.id,
    ).toBe(unknownStock.shortcode);
    expect(
      (await readWardrobe(ctx.db, other, {})).items.map(({ name }) => name),
    ).toEqual([otherShirt.name]);
  });

  it("replays a saved draft, shows stock transfer and rebuy, and restores exact membership", async () => {
    const { shirt, coat, stock, put, other, secondMember } = await closet();
    const firstDraft = saveWardrobeLookInput.parse({
      actionId: crypto.randomUUID(),
      name: "Synthetic Evening",
      productIds: [shirt.shortcode, coat.shortcode],
    });
    const saved = await saveWardrobeLook(ctx.db, ctx.actor, firstDraft);
    const replayed = await saveWardrobeLook(ctx.db, ctx.actor, firstDraft);
    expect(replayed).toEqual(saved);
    await expect(
      saveWardrobeLook(ctx.db, ctx.actor, {
        ...firstDraft,
        name: "Synthetic Different",
      }),
    ).rejects.toThrow(/action ID/);
    expect((await readWardrobeLooks(ctx.db, other, {})).looks).toEqual([
      expect.objectContaining({
        id: saved.look.id,
        canEdit: false,
        authorName: "Synthetic First",
      }),
    ]);

    await updateInventoryEntry(
      ctx.db,
      stock.id,
      { ownershipMode: "explicit", ownerLedgerPartyId: secondMember.id },
      ctx.actor,
    );
    expect(
      (await readWardrobeLooks(ctx.db, other, {})).looks[0]?.pieces,
    ).toContainEqual(
      expect.objectContaining({ productId: shirt.shortcode, available: false }),
    );
    await put(shirt.id);
    expect(
      (await readWardrobeLooks(ctx.db, ctx.actor, {})).looks[0]?.pieces,
    ).toContainEqual(
      expect.objectContaining({ productId: shirt.shortcode, available: true }),
    );

    const edited = await saveWardrobeLook(ctx.db, ctx.actor, {
      ...firstDraft,
      id: saved.look.id,
      actionId: crypto.randomUUID(),
      productIds: [coat.shortcode],
    });
    if (!saved.undoToken || !edited.undoToken)
      throw new Error("Expected undo tokens for both changes.");
    await expect(
      undoWardrobe(ctx.db, ctx.actor, { undoToken: saved.undoToken }),
    ).rejects.toThrow(/changed/);
    expect(
      await undoWardrobe(ctx.db, ctx.actor, { undoToken: edited.undoToken }),
    ).toEqual({ undone: true });
    const deleteRequest = deleteWardrobeLookInput.parse({
      actionId: crypto.randomUUID(),
      id: saved.look.id,
    });
    await expect(
      deleteWardrobeLook(ctx.db, ctx.actor, {
        ...deleteRequest,
        actionId: firstDraft.actionId,
      }),
    ).rejects.toThrow(/action ID/);
    const [deleted, replayedDelete] = await Promise.all([
      deleteWardrobeLook(ctx.db, ctx.actor, deleteRequest),
      deleteWardrobeLook(ctx.db, ctx.actor, deleteRequest),
    ]);
    expect(deleted).toEqual({ undoToken: deleteRequest.actionId });
    expect(replayedDelete).toEqual(deleted);
    const { undoToken } = replayedDelete;
    if (!undoToken) throw new Error("Expected an undo token for the deletion.");
    expect((await readWardrobeLooks(ctx.db, ctx.actor, {})).looks).toEqual([]);
    await expect(
      deleteWardrobeLook(ctx.db, other, deleteRequest),
    ).rejects.toThrow(/no longer available/);
    expect(await undoWardrobe(ctx.db, ctx.actor, { undoToken })).toEqual({
      undone: true,
    });
    expect(await deleteWardrobeLook(ctx.db, ctx.actor, deleteRequest)).toEqual(
      deleted,
    );
    const restored = (await readWardrobeLooks(ctx.db, ctx.actor, {})).looks[0];
    expect(restored?.id).toBe(saved.look.id);
    expect(restored?.pieces.map(({ productId }) => productId).sort()).toEqual(
      [shirt.shortcode, coat.shortcode].sort(),
    );
    expect(await undoWardrobe(ctx.db, ctx.actor, { undoToken })).toEqual({
      undone: false,
    });
  });

  it("filters saved looks by the current member's authorship", async () => {
    const { shirt, otherShirt, other } = await closet();
    const first = await saveWardrobeLook(ctx.db, ctx.actor, {
      actionId: crypto.randomUUID(),
      name: "Synthetic First Look",
      productIds: [shirt.shortcode],
    });
    const second = await saveWardrobeLook(ctx.db, other, {
      actionId: crypto.randomUUID(),
      name: "Synthetic Second Look",
      productIds: [otherShirt.shortcode],
    });
    const list = entityMcpListCommandSchema.parse({
      action: "list",
      entity: "inventorySet",
      filters: { authorMemberId: "@me" },
    });
    const listIds = async (userId: typeof ctx.actor.userId) => {
      const context = entityKernelContextSchema.parse(
        createTestRequestContext(ctx.db, { auth: { userId } }),
      );
      const result = await executeEntity(context, list);
      if (result.action !== "list") throw new Error("Expected a list result.");
      return result.items.map(({ id }) => id);
    };

    expect(await listIds(ctx.actor.userId)).toEqual([first.look.id]);
    expect(await listIds(other.userId)).toEqual([second.look.id]);
    await setMemberLoginParty(ctx.db, other.userId, null, ctx.actor);
    expect(await listIds(other.userId)).toEqual([]);
  });

  it("refuses generic writes, media changes, and attribution changes through merge or login reassignment", async () => {
    const { shirt, coat, other, firstMember, secondMember } = await closet();
    const draft = {
      actionId: crypto.randomUUID(),
      name: "Synthetic Look",
      productIds: [shirt.shortcode],
    };
    const saved = await saveWardrobeLook(ctx.db, ctx.actor, draft);
    const context = entityKernelContextSchema.parse(
      createTestRequestContext(ctx.db, { auth: { userId: other.userId } }),
    );
    for (const command of [
      { action: "create", entity: "inventorySet", data: { name: "Generic" } },
      {
        action: "update",
        entity: "inventorySet",
        id: saved.look.id,
        data: { name: "Generic" },
      },
      {
        action: "bulkUpdate",
        entity: "inventorySet",
        ids: [saved.look.id],
        data: { name: "Generic" },
      },
      { action: "delete", entity: "inventorySet", ids: [saved.look.id] },
      {
        action: "merge",
        entity: "inventorySet",
        keepId: saved.look.id,
        mergeIds: [saved.look.id],
      },
    ]) {
      await expect(
        Promise.resolve().then(() =>
          executeEntity(context, entityCommandSchema.parse(command)),
        ),
      ).rejects.toThrow(
        /inventorySet|inventory set|read.only|unsupported|invalid|not support/i,
      );
    }
    const entity = {
      entityKind: "inventorySet" as const,
      entityId: saved.look.id,
    };
    const pending = await createPendingImageRecord(ctx.db, {
      key: "synthetic-look-pending",
      filename: "synthetic.png",
      contentType: "image/png",
      size: 1,
    });
    const imageId = parseShortcodeFor("image", pending.shortcode);
    await expect(
      setEntityCoverPreference(ctx.db, { entity, mode: "none" }),
    ).rejects.toThrow(/Wardrobe save/);
    await expect(
      setEntityImageHidden(ctx.db, { entity, imageId, hidden: true }),
    ).rejects.toThrow(/Wardrobe save/);
    await expect(
      setImageSubjectAssociations(ctx.db, { subjects: [entity], imageId }),
    ).rejects.toThrow(/Wardrobe save/);
    await expect(
      mergeProducts(
        ctx.db,
        { keepId: coat.shortcode, mergeIds: [shirt.shortcode] },
        ctx.actor,
      ),
    ).rejects.toThrow(/undo/);
    await expect(
      mergeLedgerParties(
        ctx.db,
        { keepId: secondMember.shortcode, mergeIds: [firstMember.shortcode] },
        ctx.actor,
      ),
    ).rejects.toThrow(/undo/);

    await setMemberLoginParty(ctx.db, ctx.actor.userId, null, ctx.actor);
    await setMemberLoginParty(
      ctx.db,
      other.userId,
      firstMember.shortcode,
      ctx.actor,
    );
    await expect(
      deleteWardrobeLook(ctx.db, other, {
        actionId: crypto.randomUUID(),
        id: saved.look.id,
      }),
    ).rejects.toThrow(/original author/);
    expect((await readWardrobeLooks(ctx.db, other, {})).looks[0]?.canEdit).toBe(
      false,
    );
    if (!saved.undoToken) throw new Error("Expected an undo token.");
    expect(
      await undoWardrobe(ctx.db, other, { undoToken: saved.undoToken }),
    ).toEqual({ undone: false });
  });

  it("binds staged inspiration once after explicit household consent and keeps it through delete undo", async () => {
    const { shirt, other } = await closet();
    const storage = stubStagedUploadStorage();
    try {
      const key = "staged/synthetic-look-inspiration.png";
      const pending = await createPendingImageRecord(ctx.db, {
        key,
        filename: "synthetic-look.png",
        contentType: "image/png",
        size: ONE_PIXEL_PNG.length,
        wardrobeUploadUserId: ctx.actor.userId,
      });
      storage.objects.set(key, ONE_PIXEL_PNG);
      const imageId = parseShortcodeFor("image", pending.shortcode);
      const draft = saveWardrobeLookInput.parse({
        actionId: crypto.randomUUID(),
        productIds: [shirt.shortcode],
        name: "Synthetic Inspiration Look",
        inspirationImageId: imageId,
        shareInspirationImage: true,
      });
      await expect(
        markImageUploadedWorkflow(ctx.db, { id: imageId }),
      ).rejects.toThrow(/reserved/);
      await expect(saveWardrobeLook(ctx.db, other, draft)).rejects.toThrow(
        /upload/i,
      );
      await expect(
        saveWardrobeLook(ctx.db, ctx.actor, {
          ...draft,
          shareInspirationImage: false,
        }),
      ).rejects.toThrow(/share/);
      expect((await readWardrobeLooks(ctx.db, other, {})).looks).toEqual([]);
      const saved = await saveWardrobeLook(ctx.db, ctx.actor, draft);
      expect(saved.look.inspirationImageId).toBe(imageId);
      expect(storage.objects.has(key)).toBe(false);
      expect(await saveWardrobeLook(ctx.db, ctx.actor, draft)).toEqual(saved);
      const [promoted] = await getDb(ctx.db)
        .select({ status: image.status, key: image.key })
        .from(image)
        .where(eq(image.id, pending.id));
      expect(promoted?.status).toBe("UPLOADED");
      expect(storage.objects.get(promoted?.key ?? "")).toEqual(ONE_PIXEL_PNG);
      const { undoToken } = await deleteWardrobeLook(ctx.db, ctx.actor, {
        actionId: crypto.randomUUID(),
        id: saved.look.id,
      });
      if (!undoToken)
        throw new Error("Expected an undo token for the deletion.");
      await expect(deleteImages(ctx.db, [pending.id])).rejects.toThrow(/look/);
      expect(await undoWardrobe(ctx.db, ctx.actor, { undoToken })).toEqual({
        undone: true,
      });
      expect(
        (await readWardrobeLooks(ctx.db, other, {})).looks[0]
          ?.inspirationImageId,
      ).toBe(imageId);
      const graph = await readEntityGraph(
        ctx.db,
        {
          roots: [{ entityKind: "inventorySet", entityId: saved.look.id }],
          relationshipKeys: ["pieces", "inspiration-image"],
        },
        { includeImages: false },
      );
      expect(graph.nodes).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            entityKind: "product",
            entityId: shirt.shortcode,
          }),
          expect.objectContaining({ entityKind: "image", entityId: imageId }),
        ]),
      );
    } finally {
      storage.restore();
    }
  });

  it("sends only the reviewed own-garment fields and drops duplicate, excluded and invented combinations", async () => {
    const { shirt, coat, otherShirt, stock } = await closet();
    const provider = vi.fn<typeof generateWardrobeStyles>();
    await saveInventoryShelfCare(ctx.db, stock.id, {
      ...emptyInventoryShelfCare,
      notes: "Synthetic private care notes",
      groups: [{ quantity: 1, tags: ["Needs tailoring", "To discard"] }],
    });
    const selected = {
      anchorProductId: shirt.shortcode,
      candidateProductIds: [
        shirt.shortcode,
        coat.shortcode,
        otherShirt.shortcode,
      ],
      excludedProductIds: [coat.shortcode],
    };
    const preview = await previewWardrobeStyle(ctx.db, ctx.actor, selected);
    expect(preview.candidates).toEqual([
      {
        productId: shirt.shortcode,
        name: "Synthetic Shirt",
        brand: "Synthetic Maker",
        garmentType: "Shirt",
        color: "Indigo",
        cut: "Relaxed",
      },
    ]);
    // A cleared second color is gone from what the stylist reads.
    await updateProduct(
      ctx.db,
      shirt.id,
      { color: "Indigo / White" },
      ctx.actor,
    );
    await updateProduct(
      ctx.db,
      shirt.id,
      { secondaryColorFamily: null },
      ctx.actor,
    );
    expect(
      (await previewWardrobeStyle(ctx.db, ctx.actor, selected)).candidates,
    ).toMatchObject([{ color: "Indigo" }]);
    await updateProduct(ctx.db, shirt.id, { color: "Indigo" }, ctx.actor);
    const input = styleWardrobeInput.parse({
      ...selected,
      request: "Dinner outdoors",
      consent: true,
      previewToken: preview.previewToken,
    });
    const reason = "A light layer suits an outside dinner.";
    provider.mockResolvedValueOnce({
      options: [
        { refs: ["p1"], reason, gaps: ["A second piece"] },
        { refs: ["p2"], reason, gaps: [] },
      ],
    });
    expect(await styleWardrobe(ctx.db, ctx.actor, input, provider)).toEqual({
      options: [
        { productIds: [shirt.shortcode], reason, gaps: ["A second piece"] },
      ],
    });
    expect(provider.mock.calls[0]?.[0]).toEqual({
      anchorRef: "p1",
      request: "Dinner outdoors",
      inspirationImage: undefined,
      candidates: [
        {
          ref: "p1",
          name: "Synthetic Shirt",
          brand: "Synthetic Maker",
          garmentType: "Shirt",
          color: "Indigo",
          cut: "Relaxed",
        },
      ],
    });
    provider.mockResolvedValueOnce({
      options: [{ refs: ["p1", "p1"], reason, gaps: [] }],
    });
    expect(await styleWardrobe(ctx.db, ctx.actor, input, provider)).toEqual({
      options: [],
    });
    await saveInventoryShelfCare(ctx.db, stock.id, {
      ...emptyInventoryShelfCare,
      groups: [{ quantity: 2, tags: ["To discard"] }],
    });
    await expect(
      styleWardrobe(ctx.db, ctx.actor, input, provider),
    ).rejects.toThrow(/no longer available/);
    expect(provider).toHaveBeenCalledTimes(2);
    expect(await getDb(ctx.db).select().from(inventorySet)).toEqual([]);
  });
});
