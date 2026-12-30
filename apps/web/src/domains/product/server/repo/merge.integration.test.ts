import { GTIN_SOURCE } from "@cubby/schemas/external-id";
import type { ProductId } from "@cubby/schemas/identifiers";
import { parseEntityId, parseShortcodeFor } from "@cubby/schemas/identifiers";
import type { EditInventoryShelfInput } from "@cubby/schemas/inventory-shelf";
import { and, asc, eq, inArray } from "drizzle-orm";
import { createRepoEntity } from "tooling/factories/repo";
import { taxonomyId } from "tooling/test/product-category-fixtures";
import { TEST_ACTOR, withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { createPlanting } from "~/domains/garden/server/repo/garden";
import { createUploadedImageRecord } from "~/domains/image/server/repo/image";
import {
  createInventoryEntry,
  insertInventoryEntry,
} from "~/domains/inventory/server/repo/crud";
import {
  emptyInventoryShelfCare,
  loadInventoryShelfCare,
  saveInventoryShelfCare,
} from "~/domains/inventory/server/repo/inventory-shelf-care";
import { editInventoryShelf } from "~/domains/inventory/server/repo/inventory-shelf-write";
import { loadInventoryShelfVersions } from "~/domains/inventory/server/repo/inventory-shelf-write-state";
import { loadEffectiveInventoryOwnershipById } from "~/domains/inventory/server/repo/ownership";
import { createLocation } from "~/domains/location/server/repo/crud";
import { recordPrice } from "~/domains/price/server/repo/price";
import { discardFromInventoryEntries } from "~/domains/product/server/repo/discard";
import {
  mergeProducts,
  previewMergeProducts,
  previewProductMergeDecisions,
} from "~/domains/product/server/repo/merge";
import {
  attachProductComponents,
  listProductComponents,
} from "~/domains/product/server/repo/product-components";
import { kernelCtx } from "~/domains/run/server/service/suggestion-sweep.fixtures";
import { findOrCreateVendor } from "~/domains/vendor/server/repo/vendor";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { assignmentsInForce } from "~/server/ai/fields/repo/field-decisions";
import { getDb, withTransactionDatabase } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  auditLog,
  entityAttachment,
  entityExternalId,
  inventoryEntry,
  inventoryStockCare,
  inventoryTagTask,
  planting,
  price,
  product,
  productUnitMappings,
  task,
} from "~/server/db/schema";
import { executeEntity, executeEntityAs } from "~/server/entity-kernel/execute";
import { resolveLiveShortcode } from "~/server/generic/shortcode/repo/shortcode-resolver";
import {
  createPlantFixture,
  createProductFixture,
  makeLocationInput,
  makeProductInput,
  insertEntityAttachments,
} from "~/server/testing/repo.fixtures";

import type { ProductRepoCreateInput } from "./crud";

/**
 * `mergeProducts` exists to resolve two structural collisions that a blind FK
 * re-point cannot survive — the per-product `(source, kind)` identifier slot and
 * the `(productId, locationId)` stock slot. Both are partial unique indexes, so
 * getting either wrong doesn't produce a subtly wrong number, it aborts the
 * whole transaction. These tests exercise each one directly rather than through
 * the happy path.
 */
describe("mergeProducts", () => {
  const ctx = withTestDb();

  const resolveId = async (
    shortcode: string,
    entity: "product" | "location",
  ) => {
    const id = await resolveLiveShortcode(ctx.db, shortcode, entity);
    if (!id) throw new Error(`Failed to resolve ${entity} ${shortcode}`);
    return id;
  };

  const seedProduct = async (
    name: string,
    overrides: Omit<
      Partial<ProductRepoCreateInput>,
      "ingredientId" | "growsPlantId" | "categoryId" | "brandId"
    > & {
      categoryId?: ProductRepoCreateInput["categoryId"];
      brandId?: Parameters<typeof createProductFixture>[1]["brandId"];
    } = {},
  ) => {
    const { categoryId = null, ...productOverrides } = overrides;
    const created = await createProductFixture(
      ctx.db,
      makeProductInput({ name, ...productOverrides, categoryId }),
      TEST_ACTOR,
    );
    return {
      shortcode: created.id,
      id: parseEntityId("product", await resolveId(created.id, "product")),
    };
  };

  it("attributes a moved Expense once to its actual prior Product", async () => {
    const from = await seedProduct("Synthetic older model");
    const to = await seedProduct("Synthetic current model");
    const line = await createRepoEntity(ctx, "expense", {
      name: "Synthetic item",
      date: "2026-01-10",
      trade: "other",
      cost: 5,
      productId: from.shortcode,
      productQuantity: 1,
    });
    await mergeProducts(
      ctx.db,
      { keepId: to.shortcode, mergeIds: [from.shortcode] },
      ctx.actor,
    );
    const changes = await getDb(ctx.db)
      .select({ changes: auditLog.changes })
      .from(auditLog)
      .where(
        and(
          eq(auditLog.entityId, line.entityId),
          eq(auditLog.action, "update"),
        ),
      );
    expect(changes.map((row) => row.changes?.productId)).toEqual([
      { from: from.id, to: to.id },
    ]);
  });

  const seedLocation = async (name: string) => {
    const created = await createLocation(
      ctx.db,
      makeLocationInput({ name }),
      TEST_ACTOR,
    );
    return parseEntityId("location", await resolveId(created.id, "location"));
  };

  it("preserves both notes in requested donor order without exact duplicates", async () => {
    const keeper = await seedProduct("Synthetic notes keeper", {
      model: null,
      notes: "  Keeper research\n",
    });
    const first = await seedProduct("Synthetic notes first", {
      model: null,
      notes: "First donor research  ",
    });
    const second = await seedProduct("Synthetic notes second", {
      model: null,
      notes: "Second donor research",
    });
    const duplicate = await seedProduct("Synthetic notes duplicate", {
      model: null,
      notes: "First donor research  ",
    });
    const preview = await previewProductMergeDecisions(ctx.db, {
      keepId: keeper.id,
      mergeId: first.id,
    });
    expect(preview.decisions).toContainEqual(
      expect.objectContaining({
        field: "Notes",
        result: "  Keeper research\n\n\nFirst donor research  ",
        action: "combine",
      }),
    );
    await mergeProducts(
      ctx.db,
      {
        keepId: keeper.shortcode,
        mergeIds: [second.shortcode, first.shortcode, duplicate.shortcode],
      },
      TEST_ACTOR,
    );
    const [row] = await getDb(ctx.db)
      .select({ notes: product.notes })
      .from(product)
      .where(eq(product.id, keeper.id));
    expect(row?.notes).toBe(
      "  Keeper research\n\n\nSecond donor research\n\nFirst donor research  ",
    );
  });

  it("previews kept names, filled attributes, and combined images before merge", async () => {
    const keeper = await seedProduct("ForgeWear pocket tee black small", {
      brandId: await findOrCreateVendor(ctx.db, "ForgeWear"),
      model: null,
    });
    const incoming = await seedProduct("Dark pocket shirt from photo", {
      model: "Loose Fit",
    });
    for (const [index, item] of [keeper, incoming].entries()) {
      const photo = await createUploadedImageRecord(ctx.db, {
        key: `images/${crypto.randomUUID()}-${index}.jpg`,
        filename: `${index}.jpg`,
        contentType: "image/jpeg",
        size: 100,
      });
      await insertEntityAttachments(ctx.db, {
        entityId: item.id,
        imageId: photo.id,
      });
    }

    const before = await getDb(ctx.db)
      .select({
        entityId: entityAttachment.entityId,
        imageId: entityAttachment.imageId,
      })
      .from(entityAttachment)
      .where(
        and(
          inArray(entityAttachment.entityId, [keeper.id, incoming.id]),
          notDeleted(entityAttachment),
        ),
      );
    expect(before).toHaveLength(2);
    const preview = await previewProductMergeDecisions(ctx.db, {
      keepId: keeper.id,
      mergeId: incoming.id,
    });
    expect(preview.blockers).toEqual([]);
    expect(preview.decisions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          field: "Name",
          keeper: "ForgeWear pocket tee black small",
          incoming: "Dark pocket shirt from photo",
          result: "ForgeWear pocket tee black small",
          action: "keep",
        }),
        expect.objectContaining({
          field: "Model",
          keeper: "—",
          incoming: "Loose Fit",
          result: "Loose Fit",
          action: "fill",
        }),
        expect.objectContaining({
          field: "Images",
          keeper: "1 image",
          incoming: "1 image",
          result: "2 images",
          action: "combine",
        }),
      ]),
    );
    await mergeProducts(
      ctx.db,
      { keepId: keeper.shortcode, mergeIds: [incoming.shortcode] },
      TEST_ACTOR,
    );
    const [saved] = await getDb(ctx.db)
      .select({ name: product.name, aliases: product.aliases })
      .from(product)
      .where(eq(product.id, keeper.id))
      .limit(1);
    expect(saved?.name).toBe("ForgeWear pocket tee black small");
    expect(saved?.aliases).toContain("Dark pocket shirt from photo");
    const after = await getDb(ctx.db)
      .select({ imageId: entityAttachment.imageId })
      .from(entityAttachment)
      .where(
        and(
          eq(entityAttachment.entityId, keeper.id),
          notDeleted(entityAttachment),
        ),
      )
      .orderBy(asc(entityAttachment.sortOrder));
    expect(after.map((row) => row.imageId).sort()).toEqual(
      before.map((row) => row.imageId).sort(),
    );
    // Combining own/catalog photos does not silently choose a different cover.
    expect(after[0]?.imageId).toBe(
      before.find((row) => row.entityId === keeper.id)?.imageId,
    );
  });

  const liveExternalIds = (productId: ProductId) =>
    getDb(ctx.db)
      .select({
        source: entityExternalId.source,
        kind: entityExternalId.kind,
        externalId: entityExternalId.externalId,
        url: entityExternalId.url,
        isPrimary: entityExternalId.isPrimary,
      })
      .from(entityExternalId)
      .where(
        and(
          eq(entityExternalId.entityId, productId),
          notDeleted(entityExternalId),
        ),
      );

  const liveEntries = (productId: ProductId) =>
    getDb(ctx.db)
      .select({
        id: inventoryEntry.id,
        locationId: inventoryEntry.locationId,
        amountValue: inventoryEntry.amountValue,
        amountUnit: inventoryEntry.amountUnit,
      })
      .from(inventoryEntry)
      .where(
        and(
          eq(inventoryEntry.productId, productId),
          notDeleted(inventoryEntry),
        ),
      );

  it("refuses to merge different ISBN editions", async () => {
    const keeper = await seedProduct("Edition One", {
      barcode: "978-0-306-40615-7",
    });
    const loser = await seedProduct("Edition Two", {
      barcode: "978-0-13-110362-7",
    });

    const preview = await previewMergeProducts(ctx.db, {
      keepId: keeper.id,
      mergeIds: [loser.id],
    });
    expect(preview.blockers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "block-distinct-isbn-editions" }),
      ]),
    );

    await expect(
      mergeProducts(
        ctx.db,
        { keepId: keeper.shortcode, mergeIds: [loser.shortcode] },
        TEST_ACTOR,
      ),
    ).rejects.toThrow(/different ISBN editions/);

    // A chosen survivor value rides in the merge's transaction, so the
    // refusal leaves the survivor as it was.
    await expect(
      executeEntity(kernelCtx(ctx), {
        action: "merge",
        entity: "product",
        data: { keepId: keeper.shortcode, mergeIds: [loser.shortcode] },
        survivorValues: { name: "Edition Two" },
      }),
    ).rejects.toThrow(/different ISBN editions/);
    const survivor = await executeEntityAs(kernelCtx(ctx), "get", {
      entity: "product",
      id: keeper.shortcode,
      missing: "error",
    });
    expect(survivor.item).toMatchObject({ name: "Edition One" });
  });

  it("surfaces plantings that retain a merged source-product tombstone", async () => {
    const crop = await createPlantFixture(
      ctx.db,
      { name: "Preview crop" },
      TEST_ACTOR,
    );
    const keeper = await seedProduct("Keeper seed packet");
    const loser = await seedProduct("Original seed packet");
    const planted = await createPlanting(
      ctx.db,
      {
        plantId: crop.id,
        sourceProductId: loser.shortcode,
        status: "planned",
      },
      TEST_ACTOR,
    );

    const preview = await previewMergeProducts(ctx.db, {
      keepId: keeper.id,
      mergeIds: [loser.id],
    });
    expect(preview.sideEffects).toContainEqual(
      expect.objectContaining({
        code: "preserve-planting-source-product",
        total: 1,
        byTargetId: { [loser.id]: 1 },
      }),
    );

    await mergeProducts(
      ctx.db,
      { keepId: keeper.shortcode, mergeIds: [loser.shortcode] },
      TEST_ACTOR,
    );
    expect(
      (
        await getDb(ctx.db)
          .select({ sourceProductId: planting.sourceProductId })
          .from(planting)
          .where(eq(planting.shortcode, planted.id))
          .limit(1)
      )[0],
    ).toEqual({ sourceProductId: loser.id });
  });

  it("rejects a carried Food classification when the survivor is a planting source", async () => {
    const crop = await createPlantFixture(
      ctx.db,
      { name: "Merge category crop" },
      TEST_ACTOR,
    );
    const keeper = await seedProduct("Garden source", {
      categoryId: taxonomyId("tools"),
    });
    const loser = await seedProduct("Food evidence donor");
    await createPlanting(
      ctx.db,
      {
        plantId: crop.id,
        sourceProductId: keeper.shortcode,
        status: "planned",
      },
      TEST_ACTOR,
    );
    await getDb(ctx.db)
      .update(product)
      .set({ fdc_id: 12345 })
      .where(eq(product.id, loser.id));

    const preview = await previewMergeProducts(ctx.db, {
      keepId: keeper.id,
      mergeIds: [loser.id],
    });
    expect(preview.blockers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "block-garden-source-food-category" }),
      ]),
    );
    await expect(
      mergeProducts(
        ctx.db,
        { keepId: keeper.shortcode, mergeIds: [loser.shortcode] },
        TEST_ACTOR,
      ),
    ).rejects.toThrow(/planting source Product must be a garden product/);
    expect(
      (
        await getDb(ctx.db)
          .select({ categoryId: product.categoryId })
          .from(product)
          .where(eq(product.id, keeper.id))
          .limit(1)
      )[0],
    ).toEqual({ categoryId: taxonomyId("tools") });
  });

  const liveUnitMappings = (productId: ProductId) =>
    getDb(ctx.db)
      .select({ id: productUnitMappings.id })
      .from(productUnitMappings)
      .where(
        and(
          eq(productUnitMappings.productId, productId),
          notDeleted(productUnitMappings),
        ),
      )
      .orderBy(asc(productUnitMappings.createdAt));

  it("keeps care instructions in either direction without overwriting the survivor's", async () => {
    const careAfterMerge = async (
      keeperCare: string | null,
      loserCare: string | null,
    ) => {
      const tag = `${keeperCare}/${loserCare}`;
      const keeper = await seedProduct(`Synthetic garment keeper ${tag}`, {
        careInstructions: keeperCare,
      });
      const loser = await seedProduct(`Synthetic garment donor ${tag}`, {
        careInstructions: loserCare,
      });
      await mergeProducts(
        ctx.db,
        { keepId: keeper.shortcode, mergeIds: [loser.shortcode] },
        TEST_ACTOR,
      );
      const [survivor] = await getDb(ctx.db)
        .select({ careInstructions: product.careInstructions })
        .from(product)
        .where(eq(product.id, keeper.id))
        .limit(1);
      return survivor?.careInstructions;
    };

    expect(await careAfterMerge(null, "Line dry")).toBe("Line dry");
    expect(await careAfterMerge("Hand wash", null)).toBe("Hand wash");
    expect(await careAfterMerge("Hand wash", "Line dry")).toBe("Hand wash");
  });

  const apparelFacts = {
    size: "M",
    sizeSystem: "Alpha",
    color: "Slate",
    fit: "Regular",
    materialComposition: "100% Cotton",
    careInstructions: "Line dry",
  };
  const clearedApparel = {
    size: null,
    sizeSystem: null,
    color: null,
    fit: null,
    materialComposition: null,
    careInstructions: null,
  };
  const apparelOf = async (id: ProductId) =>
    (
      await getDb(ctx.db)
        .select({
          size: product.size,
          sizeSystem: product.sizeSystem,
          color: product.color,
          fit: product.fit,
          materialComposition: product.materialComposition,
          careInstructions: product.careInstructions,
        })
        .from(product)
        .where(eq(product.id, id))
        .limit(1)
    )[0];

  const garmentFacts = {
    garmentType: "T-shirt",
    colorFamily: "Blue",
    secondaryColorFamily: "White",
  } as const;
  const blueShade = "#4779AB";

  const garmentCases: Array<{
    scenario: string;
    keeperFacts: Partial<ProductRepoCreateInput>;
    keeperShade?: string;
    donorFacts: Partial<ProductRepoCreateInput>;
    donorShade: string;
    clear?: {
      garmentType?: null;
      colorFamily?: null;
      secondaryColorFamily?: null;
    };
    expected: Pick<
      typeof product.$inferSelect,
      "garmentType" | "colorFamily" | "secondaryColorFamily" | "colorSwatchHex"
    >;
  }> = [
    {
      scenario: "compatible donor",
      keeperFacts: {},
      donorFacts: garmentFacts,
      donorShade: blueShade,
      expected: { ...garmentFacts, colorSwatchHex: blueShade },
    },
    {
      scenario: "swapped families",
      keeperFacts: { colorFamily: "Blue" },
      donorFacts: {
        ...garmentFacts,
        colorFamily: "White",
        secondaryColorFamily: "Blue",
      },
      donorShade: "#FFFFFF",
      expected: {
        ...garmentFacts,
        secondaryColorFamily: null,
        colorSwatchHex: null,
      },
    },
    {
      scenario: "conflicting secondary family",
      keeperFacts: { colorFamily: "Blue", secondaryColorFamily: "White" },
      donorFacts: { ...garmentFacts, secondaryColorFamily: "Green" },
      donorShade: blueShade,
      expected: { ...garmentFacts, colorSwatchHex: null },
    },
    {
      scenario: "a donor shade that disagrees with its family",
      keeperFacts: {},
      donorFacts: garmentFacts,
      donorShade: "#FFFFFF",
      expected: { ...garmentFacts, colorSwatchHex: "#FFFFFF" },
    },
    {
      scenario: "a keeper shade that disagrees with its family",
      keeperFacts: garmentFacts,
      keeperShade: "#FFFFFF",
      donorFacts: garmentFacts,
      donorShade: blueShade,
      expected: { ...garmentFacts, colorSwatchHex: "#FFFFFF" },
    },
    {
      scenario: "a keeper with only a shade",
      keeperFacts: {},
      keeperShade: "#112233",
      donorFacts: garmentFacts,
      donorShade: blueShade,
      expected: {
        garmentType: "T-shirt",
        colorFamily: null,
        secondaryColorFamily: null,
        colorSwatchHex: "#112233",
      },
    },
    {
      scenario: "valid keeper shade",
      keeperFacts: garmentFacts,
      keeperShade: "#386DA2",
      donorFacts: garmentFacts,
      donorShade: blueShade,
      expected: { ...garmentFacts, colorSwatchHex: "#386DA2" },
    },
    {
      scenario: "explicit None",
      keeperFacts: garmentFacts,
      donorFacts: garmentFacts,
      donorShade: blueShade,
      clear: {
        garmentType: null,
        colorFamily: null,
        secondaryColorFamily: null,
      },
      expected: {
        garmentType: null,
        colorFamily: null,
        secondaryColorFamily: null,
        colorSwatchHex: null,
      },
    },
    {
      scenario: "explicit None for secondary only",
      keeperFacts: garmentFacts,
      donorFacts: garmentFacts,
      donorShade: blueShade,
      clear: { secondaryColorFamily: null },
      expected: {
        ...garmentFacts,
        secondaryColorFamily: null,
        colorSwatchHex: null,
      },
    },
  ];

  it.each(garmentCases)(
    "previews and merges garment facts for $scenario",
    async ({
      keeperFacts,
      keeperShade,
      donorFacts,
      donorShade,
      clear,
      expected,
    }) => {
      const keeper = await seedProduct("Synthetic garment keeper", keeperFacts);
      const donor = await seedProduct("Synthetic garment donor", donorFacts);
      // The derived shade is read-only at the product write boundary.
      if (keeperShade) {
        await getDb(ctx.db)
          .update(product)
          .set({ colorSwatchHex: keeperShade })
          .where(eq(product.id, keeper.id));
      }
      await getDb(ctx.db)
        .update(product)
        .set({ colorSwatchHex: donorShade })
        .where(eq(product.id, donor.id));
      if (clear) {
        await executeEntity(kernelCtx(ctx), {
          action: "update",
          entity: "product",
          id: keeper.shortcode,
          data: clear,
        });
      }

      const preview = await previewProductMergeDecisions(ctx.db, {
        keepId: keeper.id,
        mergeId: donor.id,
      });
      expect(
        Object.fromEntries(
          preview.decisions.map(({ field, result }) => [field, result]),
        ),
      ).toMatchObject({
        "Garment type": expected.garmentType ?? "—",
        "Color family": expected.colorFamily ?? "—",
        "Secondary color family": expected.secondaryColorFamily ?? "—",
        "Own shade": expected.colorSwatchHex ?? "—",
      });

      await mergeProducts(
        ctx.db,
        { keepId: keeper.shortcode, mergeIds: [donor.shortcode] },
        TEST_ACTOR,
      );
      const [survivor] = await getDb(ctx.db)
        .select({
          garmentType: product.garmentType,
          colorFamily: product.colorFamily,
          secondaryColorFamily: product.secondaryColorFamily,
          colorSwatchHex: product.colorSwatchHex,
        })
        .from(product)
        .where(eq(product.id, keeper.id));
      expect(survivor).toEqual(expected);
    },
  );

  it.each(["update", "bulkUpdate"] as const)(
    "leaves apparel facts a member emptied through %s empty after a merge",
    async (action) => {
      const keeper = await seedProduct("Synthetic cleared garment", {
        ...apparelFacts,
        careInstructions: "Hand wash",
      });
      const donor = await seedProduct("Synthetic garment donor", apparelFacts);
      await executeEntity(
        kernelCtx(ctx),
        action === "update"
          ? {
              action,
              entity: "product",
              id: keeper.shortcode,
              data: { ...clearedApparel, fit: "" },
            }
          : {
              action,
              entity: "product",
              ids: [keeper.shortcode],
              data: { ...clearedApparel, fit: " " },
            },
      );

      const summary = await mergeProducts(
        ctx.db,
        { keepId: keeper.shortcode, mergeIds: [donor.shortcode] },
        TEST_ACTOR,
      );

      expect(summary.carriedFields).toEqual([]);
      expect(await apparelOf(keeper.id)).toEqual(clearedApparel);
    },
  );

  it("fills a blank the member never emptied and keeps a value entered after a clear", async () => {
    const keeper = await seedProduct("Synthetic corrected garment", {
      careInstructions: "Hand wash",
    });
    const donor = await seedProduct("Synthetic garment donor", apparelFacts);
    const save = (data: {
      careInstructions: string | null;
      materialComposition?: null;
    }) =>
      executeEntity(kernelCtx(ctx), {
        action: "update",
        entity: "product",
        id: keeper.shortcode,
        data,
      });
    // A form can send back a field that was already blank; that is no clear.
    await save({ careInstructions: null, materialComposition: null });
    await save({ careInstructions: "Dry clean" });

    const held = await assignmentsInForce(ctx.db, "product", keeper.id, [
      "careInstructions",
      "materialComposition",
    ]);
    expect(Object.fromEntries(held)).toEqual({
      careInstructions: { kind: "set", value: "Dry clean" },
    });

    await mergeProducts(
      ctx.db,
      { keepId: keeper.shortcode, mergeIds: [donor.shortcode] },
      TEST_ACTOR,
    );
    expect(await apparelOf(keeper.id)).toEqual({
      ...apparelFacts,
      careInstructions: "Dry clean",
    });
  });

  it("records no clear for a fact a bulk edit left blank beside a changed one", async () => {
    const keeper = await seedProduct("Synthetic bulk-edited garment", {
      model: "SYN-1",
      careInstructions: "Hand wash",
    });
    const donor = await seedProduct("Synthetic garment donor", {
      ...apparelFacts,
      model: "SYN-2",
    });
    await executeEntity(kernelCtx(ctx), {
      action: "bulkUpdate",
      entity: "product",
      ids: [keeper.shortcode],
      data: {
        model: null,
        careInstructions: null,
        materialComposition: null,
        fit: "",
      },
    });

    await mergeProducts(
      ctx.db,
      { keepId: keeper.shortcode, mergeIds: [donor.shortcode] },
      TEST_ACTOR,
    );

    const [survivor] = await getDb(ctx.db)
      .select({ model: product.model })
      .from(product)
      .where(eq(product.id, keeper.id));
    expect(survivor?.model).toBeNull();
    expect(await apparelOf(keeper.id)).toEqual({
      ...apparelFacts,
      careInstructions: null,
    });
  });

  it.each([
    ["fills a model that was already blank", null, "SYN-2"],
    ["keeps a model the member emptied", "SYN-1", null],
  ] as const)(
    "%s after a bulk edit sends a blank one",
    async (_, before, want) => {
      const keeper = await seedProduct("Synthetic bulk-edited model", {
        model: before,
      });
      const donor = await seedProduct("Synthetic model donor", {
        model: "SYN-2",
      });
      await executeEntity(kernelCtx(ctx), {
        action: "bulkUpdate",
        entity: "product",
        ids: [keeper.shortcode],
        data: { model: "" },
      });
      await mergeProducts(
        ctx.db,
        { keepId: keeper.shortcode, mergeIds: [donor.shortcode] },
        TEST_ACTOR,
      );

      const [survivor] = await getDb(ctx.db)
        .select({ model: product.model })
        .from(product)
        .where(eq(product.id, keeper.id));
      expect(survivor?.model).toBe(want);
    },
  );

  it("fills a purchase-created survivor's empty brandName from the photo-created loser", async () => {
    // An unknown Brand on the keeper must carry the donor's canonical reference.
    const keeper = await seedProduct("Everyday Crew Tee Heather Gray", {
      brandId: null,
    });
    const loser = await seedProduct("Example Brand Crew tee — Gray, M", {
      brandId: await findOrCreateVendor(ctx.db, "Example Brand"),
    });

    const summary = await mergeProducts(
      ctx.db,
      { keepId: keeper.shortcode, mergeIds: [loser.shortcode] },
      TEST_ACTOR,
    );

    expect(summary.carriedFields).toContain("brandId");
    const [survivor] = await getDb(ctx.db)
      .select({ brandId: product.brandId })
      .from(product)
      .where(eq(product.id, keeper.id))
      .limit(1);
    expect(survivor?.brandId).toBe(
      await findOrCreateVendor(ctx.db, "Example Brand"),
    );
  });

  it("soft-deletes the losers and folds their identity into the survivor", async () => {
    const keeper = await seedProduct("Cordless Drill", {
      model: "DCD791D2",
      aliases: ["Drill"],
    });
    const loser = await seedProduct("20V MAX Drill Kit", {
      model: "DCD791D2",
      // The keeper has none of these, so each is a gap the merge fills.
      barcode: "012345678905",
      notes: "From the retailer import",
    });
    const loserPrice = await recordPrice(
      ctx.db,
      {
        productId: loser.shortcode,
        vendorId: null,
        seenOn: "2026-04-01",
        price: 199,
        amount: { value: 1, unit: "each" },
        estimated: false,
        sourceUrl: null,
        note: "Retailer page",
      },
      TEST_ACTOR,
    );

    const preview = await previewMergeProducts(ctx.db, {
      keepId: keeper.id,
      mergeIds: [loser.id],
    });
    const planned = new Map(
      preview.changes.map((change) => [change.code, change.total]),
    );

    const summary = await mergeProducts(
      ctx.db,
      { keepId: keeper.shortcode, mergeIds: [loser.shortcode] },
      TEST_ACTOR,
    );

    expect(summary.deletedIds).toEqual([loser.shortcode]);
    // Presentation and execution are two views of the same ProductMergePlan:
    // preview presents it, while mutation rebuilds it under lock and executes
    // its exact carry/fold decisions.
    expect(planned.get("soft-delete-merged-product")).toBe(
      summary.deletedIds.length,
    );
    expect(planned.get("carry-product-aliases")).toBe(
      summary.aliasesAdded.length,
    );
    expect(planned.get("carry-product-fields")).toBe(
      summary.carriedFields.length,
    );
    const rows = await getDb(ctx.db)
      .select({
        id: product.id,
        aliases: product.aliases,
        notes: product.notes,
        deletedAt: product.deletedAt,
      })
      .from(product)
      .where(eq(product.model, "DCD791D2"));
    const survivor = rows.find((row) => row.id === keeper.id);
    const dead = rows.find((row) => row.id === loser.id);
    expect(dead?.deletedAt).not.toBeNull();
    expect(survivor?.aliases).toContain("20V MAX Drill Kit");
    expect(survivor?.notes).toBe("From the retailer import");
    const movedPrices = await getDb(ctx.db)
      .select({ shortcode: price.shortcode, productId: price.productId })
      .from(price)
      .where(and(eq(price.productId, keeper.id), notDeleted(price)));
    expect(movedPrices).toEqual([
      { shortcode: loserPrice.output.id, productId: keeper.id },
    ]);
    expect(summary.carriedFields).not.toContain("upc");
    const survivorGtins = await getDb(ctx.db)
      .select({
        externalId: entityExternalId.externalId,
        isPrimary: entityExternalId.isPrimary,
      })
      .from(entityExternalId)
      .where(
        and(
          eq(entityExternalId.entityId, keeper.id),
          eq(entityExternalId.source, GTIN_SOURCE),
          notDeleted(entityExternalId),
        ),
      );
    expect(survivorGtins).toEqual([
      { externalId: "00012345678905", isPrimary: true },
    ]);
  });

  it("dedupes separately stored product images with the same verified hash", async () => {
    const keeper = await seedProduct("Image keeper");
    const loser = await seedProduct("Image duplicate");
    const sha256 = "a".repeat(64);
    const keeperImage = await createUploadedImageRecord(ctx.db, {
      key: `images/${crypto.randomUUID()}-keeper.jpg`,
      filename: "keeper.jpg",
      contentType: "image/jpeg",
      size: 100,
      sha256,
    });
    const loserImage = await createUploadedImageRecord(ctx.db, {
      key: `images/${crypto.randomUUID()}-loser.jpg`,
      filename: "loser.jpg",
      contentType: "image/jpeg",
      size: 100,
      sha256,
    });
    await insertEntityAttachments(ctx.db, [
      { entityId: keeper.id, imageId: keeperImage.id },
      { entityId: loser.id, imageId: loserImage.id },
    ]);

    await mergeProducts(
      ctx.db,
      { keepId: keeper.shortcode, mergeIds: [loser.shortcode] },
      TEST_ACTOR,
    );

    const liveImages = await getDb(ctx.db)
      .select({ imageId: entityAttachment.imageId })
      .from(entityAttachment)
      .where(
        and(
          eq(entityAttachment.entityId, keeper.id),
          notDeleted(entityAttachment),
        ),
      );
    expect(liveImages).toEqual([{ imageId: keeperImage.id }]);
  });

  it("demotes rather than destroys a colliding external-id slot", async () => {
    const keeper = await seedProduct("Keeper Grinder", {
      model: "GRINDER-1",
      externalIds: [
        {
          source: "homedepot",
          kind: "retailer_sku",
          externalId: "HD-KEEPER",
          url: null,
        },
      ],
    });
    const loser = await seedProduct("Loser Grinder", {
      model: "GRINDER-1",
      externalIds: [
        {
          source: "homedepot",
          kind: "retailer_sku",
          externalId: "HD-LOSER",
          url: "https://example.test/loser",
        },
        {
          source: "amazon",
          kind: "asin",
          externalId: "B00LOSER01",
          url: null,
        },
      ],
    });

    const preview = await previewMergeProducts(ctx.db, {
      keepId: keeper.id,
      mergeIds: [loser.id],
    });
    const planned = new Map(
      preview.changes.map((change) => [change.code, change.total]),
    );

    const summary = await mergeProducts(
      ctx.db,
      { keepId: keeper.shortcode, mergeIds: [loser.shortcode] },
      TEST_ACTOR,
    );

    expect(summary.externalIdsMoved).toBe(1);
    expect(planned.get("repoint-product-identifiers")).toBe(
      summary.externalIdsMoved,
    );
    expect(planned.get("demote-conflicting-external-id")).toBe(
      summary.externalIdsDemoted.length,
    );
    // Kept, not discarded. Each identifier is a live retailer listing, so
    // destroying one meant the next order line quoting it re-minted the
    // duplicate the merge had just removed.
    expect(summary.externalIdsDemoted).toEqual([
      {
        source: "homedepot",
        kind: "retailer_sku",
        externalId: "HD-LOSER",
      },
    ]);
    // No same-value case exists to count: the global unique on
    // (source, kind, externalId) forbids two live rows sharing an identifier,
    // so a slot collision is always two DIFFERENT values.

    const survivorIds = await liveExternalIds(keeper.id);
    const bySlot = new Map(
      survivorIds
        .filter((row) => row.isPrimary)
        .map((row) => [`${row.source}/${row.kind}`, row]),
    );
    expect(bySlot.get("homedepot/retailer_sku")?.externalId).toBe("HD-KEEPER");
    // ...but the url the keeper's row lacked is carried over
    // (fill-never-overwrite).
    expect(bySlot.get("homedepot/retailer_sku")?.url).toBe(
      "https://example.test/loser",
    );
    expect(bySlot.get("amazon/asin")?.externalId).toBe("B00LOSER01");
    expect(
      survivorIds.filter((row) => !row.isPrimary).map((row) => row.externalId),
    ).toEqual(["HD-LOSER"]);
    // Nothing is left pointing at the merged-away product.
    expect(await liveExternalIds(loser.id)).toHaveLength(0);
  });

  it("sums stock in a shared location instead of losing a row", async () => {
    const shelf = await seedLocation("Merge Shelf");
    const otherShelf = await seedLocation("Merge Other Shelf");
    const keeper = await seedProduct("Keeper Bit Set", { model: "BITS-1" });
    const loser = await seedProduct("Loser Bit Set", { model: "BITS-1" });

    await createInventoryEntry(
      ctx.db,
      {
        productId: keeper.id,
        locationId: shelf,
        amount: { value: 2, unit: "each" },
      },
      TEST_ACTOR,
    );
    await createInventoryEntry(
      ctx.db,
      {
        productId: loser.id,
        locationId: shelf,
        amount: { value: 3, unit: "each" },
      },
      TEST_ACTOR,
    );
    await createInventoryEntry(
      ctx.db,
      {
        productId: loser.id,
        locationId: otherShelf,
        amount: { value: 5, unit: "each" },
      },
      TEST_ACTOR,
    );

    const summary = await mergeProducts(
      ctx.db,
      { keepId: keeper.shortcode, mergeIds: [loser.shortcode] },
      TEST_ACTOR,
    );

    expect(summary.inventoryMerged).toBe(1);
    expect(summary.inventoryMoved).toBe(1);

    const entries = await liveEntries(keeper.id);
    expect(entries).toHaveLength(2);
    // The colliding entry ADDS rather than one row winning or the insert
    // erroring — the whole point of the fold.
    expect(entries.find((e) => e.locationId === shelf)?.amountValue).toBe(5);
    expect(entries.find((e) => e.locationId === otherShelf)?.amountValue).toBe(
      5,
    );
    expect(await liveEntries(loser.id)).toHaveLength(0);
  });

  it("transfers a folded stock reminder and detaches it when the survivor loses its tag", async () => {
    const shelf = await seedLocation("Synthetic equipment shelf");
    const keeper = await seedProduct("Synthetic pump");
    const loser = await seedProduct("Synthetic compressor");
    const owner = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic stock owner",
      kind: "member",
      userId: TEST_ACTOR.userId,
    });
    const stock = (productId: ProductId) =>
      insertInventoryEntry(
        ctx.db,
        {
          productId,
          locationId: shelf,
          amount: { value: 1, unit: "each" },
          ownershipMode: "explicit",
          ownerLedgerPartyId: owner.id,
        },
        TEST_ACTOR,
      );
    const target = await stock(keeper.id);
    const source = await stock(loser.id);
    const edit = async (
      entry: typeof source,
      change: EditInventoryShelfInput["change"],
    ) => {
      const version = (
        await loadInventoryShelfVersions(ctx.db, [entry.id])
      ).get(entry.id);
      if (!version) throw new Error("Missing synthetic stock version");
      return editInventoryShelf(ctx.db, TEST_ACTOR, {
        inventoryId: parseShortcodeFor("inventory", entry.shortcode),
        version,
        requestId: crypto.randomUUID(),
        change,
      });
    };
    const tag = "Needs service";
    await edit(source, {
      kind: "tags",
      groups: [{ tags: [tag], quantity: 1 }],
    });
    await edit(source, { kind: "reminder", tag, dueDate: "2030-01-02" });
    const original = (await loadInventoryShelfCare(ctx.db, [source.id])).get(
      source.id,
    );
    const [reminder] = original?.reminders ?? [];
    if (!original || !reminder) throw new Error("Missing synthetic reminder");

    await expect(
      mergeProducts(
        ctx.db,
        { keepId: keeper.shortcode, mergeIds: [loser.shortcode] },
        TEST_ACTOR,
      ),
    ).resolves.toMatchObject({ inventoryMerged: 1 });
    const care = await loadInventoryShelfCare(ctx.db, [source.id, target.id]);
    expect(care.get(target.id)).toEqual(original);
    expect(care.get(source.id)).toEqual({ ...original, reminders: [] });
    const archivedLinks = await getDb(ctx.db)
      .select({ taskId: inventoryTagTask.taskId })
      .from(inventoryTagTask)
      .where(eq(inventoryTagTask.inventoryEntryId, source.id));
    expect(archivedLinks).toEqual([]);

    await edit(target, { kind: "tags", groups: [] });
    expect(
      (await loadInventoryShelfCare(ctx.db, [target.id])).get(target.id),
    ).toBeUndefined();
    const [cleared] = await getDb(ctx.db)
      .select({
        deletedAt: task.deletedAt,
        status: task.status,
        dueDate: task.dueDate,
      })
      .from(task)
      .where(eq(task.shortcode, reminder.id));
    expect(cleared).toEqual({
      deletedAt: null,
      status: "not_started",
      dueDate: reminder.dueDate,
    });
  });

  it("holds a fold with legacy private care even when both entries inherit the same owner", async () => {
    const shelf = await seedLocation("Synthetic shared shelf");
    const keeper = await seedProduct("Synthetic jacket model");
    const loser = await seedProduct("Synthetic coat model");
    const owner = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic common owner",
      kind: "member",
    });
    for (const item of [keeper, loser]) {
      await createRepoEntity(ctx, "expense", {
        name: "Synthetic garment acquisition",
        date: "2026-01-10",
        trade: "other",
        cost: 5,
        productId: item.shortcode,
        productQuantity: 1,
        beneficiaries: [
          {
            partyId: parseShortcodeFor("ledgerParty", owner.shortcode),
            weight: 1,
          },
        ],
      });
      await insertInventoryEntry(
        ctx.db,
        {
          productId: item.id,
          locationId: shelf,
          amount: { value: 1, unit: "each" },
        },
        TEST_ACTOR,
      );
    }
    const [target] = await liveEntries(keeper.id);
    const [source] = await liveEntries(loser.id);
    if (!source || !target) throw new Error("Missing synthetic stock");
    for (const row of [source, target]) {
      expect(
        await loadEffectiveInventoryOwnershipById(ctx.db, row.id),
      ).toMatchObject({
        mode: "inherit",
        effectiveOwner: { id: owner.shortcode },
      });
    }
    const dueDate = "2030-01-02";
    const reminder = await insertFieldsFixture(ctx.db, "task", {
      name: "Alter synthetic coat",
      trade: "crafts",
      dueDate,
    });
    const tag = "Needs tailoring";
    const care = {
      notes: "Synthetic private notes",
      groups: [{ tags: [tag], quantity: 1 }],
      reminders: [
        {
          id: parseShortcodeFor("task", reminder.shortcode),
          tag,
          dueDate,
          done: false,
        },
      ],
    };
    // Model persisted stock from before the explicit ownership requirement.
    await getDb(ctx.db).insert(inventoryStockCare).values({
      inventoryEntryId: source.id,
      groups: care.groups,
      notes: care.notes,
    });
    await getDb(ctx.db).insert(inventoryTagTask).values({
      inventoryEntryId: source.id,
      tag,
      taskId: reminder.id,
    });

    const preview = await previewMergeProducts(ctx.db, {
      keepId: keeper.id,
      mergeIds: [loser.id],
    });
    expect(preview.blockers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "block-inventory-shelf-care-conflict",
        }),
      ]),
    );
    await expect(
      mergeProducts(
        ctx.db,
        {
          keepId: keeper.shortcode,
          mergeIds: [loser.shortcode],
        },
        TEST_ACTOR,
      ),
    ).rejects.toThrow(/Confirm ownership on stock/);
    expect(await liveEntries(loser.id)).toEqual([source]);
    expect(
      (await loadInventoryShelfCare(ctx.db, [source.id])).get(source.id),
    ).toEqual(care);
  });

  it("refuses — and previews a blocker — when shared-location units disagree", async () => {
    const shelf = await seedLocation("Mismatch Shelf");
    const keeper = await seedProduct("Keeper Screws", { model: "SCREW-1" });
    const loser = await seedProduct("Loser Screws", { model: "SCREW-1" });

    await createInventoryEntry(
      ctx.db,
      {
        productId: keeper.id,
        locationId: shelf,
        amount: { value: 2, unit: "each" },
      },
      TEST_ACTOR,
    );
    await createInventoryEntry(
      ctx.db,
      {
        productId: loser.id,
        locationId: shelf,
        amount: { value: 1, unit: "box" },
      },
      TEST_ACTOR,
    );

    // The preview surfaces it BEFORE the destructive action, which is the only
    // thing a preview is allowed to gate confirmation on.
    const preview = await previewMergeProducts(ctx.db, {
      keepId: keeper.id,
      mergeIds: [loser.id],
    });
    expect(preview.blockers).toHaveLength(1);
    expect(preview.blockers[0]?.code).toBe("block-inventory-unit-mismatch");

    await expect(
      mergeProducts(
        ctx.db,
        { keepId: keeper.shortcode, mergeIds: [loser.shortcode] },
        TEST_ACTOR,
      ),
    ).rejects.toThrow(/different units/);

    // Nothing was written — the whole merge rolls back.
    const [survivor] = await getDb(ctx.db)
      .select({ deletedAt: product.deletedAt })
      .from(product)
      .where(eq(product.id, loser.id))
      .limit(1);
    expect(survivor?.deletedAt).toBeNull();
  });

  it("persists the same measured quantity for the stock and its tags when folding multiple rows", async () => {
    const shelf = await seedLocation("Synthetic clay shelf");
    const products = await Promise.all(
      [1, 2, 3].map((number) => seedProduct(`Synthetic clay ${number}`)),
    );
    const tags = ["Keep covered"];
    const rows = await Promise.all(
      products.map(async ({ id }, index) => {
        const value = [0.1, 0.2, 0.3][index]!;
        return withTransactionDatabase(ctx.db, async (db) => {
          const row = await insertInventoryEntry(
            db,
            {
              productId: id,
              locationId: shelf,
              amount: { value, unit: "kg" },
            },
            TEST_ACTOR,
          );
          await saveInventoryShelfCare(db, row.id, {
            ...emptyInventoryShelfCare,
            groups: [{ tags, quantity: value }],
          });
          return row;
        });
      }),
    );
    const [keeper, ...losers] = products;
    if (!keeper) throw new Error("Expected a synthetic keeper");
    const preview = await previewMergeProducts(ctx.db, {
      keepId: keeper.id,
      mergeIds: losers.map(({ id }) => id),
    });
    expect(preview.blockers).toEqual([]);
    await expect(
      mergeProducts(
        ctx.db,
        {
          keepId: keeper.shortcode,
          mergeIds: losers.map(({ shortcode }) => shortcode),
        },
        TEST_ACTOR,
      ),
    ).resolves.toMatchObject({ inventoryMerged: 2 });
    const [survivor] = await liveEntries(keeper.id);
    if (!survivor) throw new Error("Expected surviving measured stock");
    expect(survivor.id).toBe(rows[0]?.id);
    expect(survivor.amountValue).toBe(0.6);
    const care = (await loadInventoryShelfCare(ctx.db, [survivor.id])).get(
      survivor.id,
    );
    expect(care?.groups).toEqual([{ tags, quantity: survivor.amountValue }]);
  });

  it.each([
    [0.7, 0.8],
    [0.2, 0.3],
  ])(
    "can discard the entire measured stock after merging 0.1 kg with %s kg",
    async (donorAmount, combined) => {
      const shelf = await seedLocation("Synthetic clay shelf");
      const keeper = await seedProduct("Synthetic clay A");
      const donor = await seedProduct("Synthetic clay B");
      const tags = ["Keep covered"];
      for (const [productId, value] of [
        [keeper.id, 0.1],
        [donor.id, donorAmount],
      ] as const) {
        const row = await insertInventoryEntry(
          ctx.db,
          {
            productId,
            locationId: shelf,
            amount: { value, unit: "kg" },
          },
          TEST_ACTOR,
        );
        await saveInventoryShelfCare(ctx.db, row.id, {
          ...emptyInventoryShelfCare,
          groups: [{ tags, quantity: value }],
        });
      }
      await mergeProducts(
        ctx.db,
        {
          keepId: keeper.shortcode,
          mergeIds: [donor.shortcode],
        },
        TEST_ACTOR,
      );
      const [survivor] = await liveEntries(keeper.id);
      if (!survivor) throw new Error("Expected measured stock after the fold");
      expect(survivor.amountValue).toBe(combined);
      expect(
        (await loadInventoryShelfCare(ctx.db, [survivor.id])).get(survivor.id)
          ?.groups,
      ).toEqual([{ tags, quantity: combined }]);
      const { items } = await discardFromInventoryEntries(
        ctx.db,
        {
          date: "2026-01-02",
          reason: null,
          items: [{ inventoryEntryId: survivor.id, quantity: combined }],
        },
        TEST_ACTOR,
      );
      expect(items[0]?.inventory).toMatchObject({
        removed: true,
        remainingValue: null,
      });
      expect(await liveEntries(keeper.id)).toEqual([]);
    },
  );

  it("previews and refuses an inventory fold over an archived task link", async () => {
    const shelf = await seedLocation("Synthetic workshop shelf");
    const keeper = await seedProduct("Synthetic saw A");
    const donor = await seedProduct("Synthetic saw B");
    const stock = (productId: ProductId) =>
      insertInventoryEntry(
        ctx.db,
        {
          productId,
          locationId: shelf,
          amount: { value: 1, unit: "each" },
          ownershipMode: "explicit",
          ownerLedgerPartyId: null,
        },
        TEST_ACTOR,
      );
    await stock(keeper.id);
    const source = await stock(donor.id);
    const tag = "Needs sharpening";
    await saveInventoryShelfCare(ctx.db, source.id, {
      ...emptyInventoryShelfCare,
      groups: [{ tags: [tag], quantity: 1 }],
    });
    const archived = await insertFieldsFixture(ctx.db, "task", {
      name: "Synthetic archived reminder",
      trade: "crafts",
      deletedAt: new Date(),
    });
    await getDb(ctx.db).insert(inventoryTagTask).values({
      inventoryEntryId: source.id,
      tag,
      taskId: archived.id,
    });
    const preview = await previewMergeProducts(ctx.db, {
      keepId: keeper.id,
      mergeIds: [donor.id],
    });
    expect(preview.blockers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "block-inventory-shelf-care-conflict",
        }),
      ]),
    );
    await expect(
      mergeProducts(
        ctx.db,
        {
          keepId: keeper.shortcode,
          mergeIds: [donor.shortcode],
        },
        TEST_ACTOR,
      ),
    ).rejects.toThrow(/restore the task before moving its link/);
    expect(await liveEntries(donor.id)).toEqual([
      expect.objectContaining({ id: source.id, amountValue: 1 }),
    ]);
  });

  /**
   * `ProductComponent` is the one incoming edge that points Product at Product,
   * so a merge does not merely move rows between disjoint sets — it identifies
   * two nodes of a DAG. That makes two things possible here and nowhere else in
   * this file: the merge can create a cycle, and the SAME partial-unique slot
   * wants opposite fold rules depending on which end of the edge is merging.
   */
  describe("kit composition", () => {
    const componentCodes = async (parentId: ProductId) =>
      (await listProductComponents(ctx.db, parentId)).map((c) => c.productId);

    const componentQuantity = async (parentId: ProductId, code: string) =>
      (await listProductComponents(ctx.db, parentId)).find(
        (c) => c.productId === code,
      )?.quantity;

    it("refuses to merge a kit into a part it contains, several hops down", async () => {
      const kit = await seedProduct("Combo Kit", { model: "KIT-1" });
      const mid = await seedProduct("Sub Assembly", { model: "KIT-2" });
      const leaf = await seedProduct("Deep Part", { model: "KIT-1" });
      await attachProductComponents(
        ctx.db,
        kit.id,
        [{ productId: mid.id, quantity: 1 }],
        TEST_ACTOR,
      );
      await attachProductComponents(
        ctx.db,
        mid.id,
        [{ productId: leaf.id, quantity: 1 }],
        TEST_ACTOR,
      );

      const preview = await previewMergeProducts(ctx.db, {
        keepId: kit.id,
        mergeIds: [leaf.id],
      });
      expect(preview.blockers.map((b) => b.code)).toContain(
        "block-component-cycle",
      );

      await expect(
        mergeProducts(
          ctx.db,
          { keepId: kit.shortcode, mergeIds: [leaf.shortcode] },
          TEST_ACTOR,
        ),
      ).rejects.toThrow(/contain itself/);

      const [dead] = await getDb(ctx.db)
        .select({ deletedAt: product.deletedAt })
        .from(product)
        .where(eq(product.id, leaf.id))
        .limit(1);
      expect(dead?.deletedAt).toBeNull();
    });

    it("dedupes a component two merging kits list at the same quantity", async () => {
      const keeper = await seedProduct("Keeper Kit", { model: "DUP-1" });
      const loser = await seedProduct("Loser Kit", { model: "DUP-1" });
      const shared = await seedProduct("Shared Bit", { model: "DUP-3" });
      const only = await seedProduct("Loser-only Bit", { model: "DUP-4" });
      await attachProductComponents(
        ctx.db,
        keeper.id,
        [{ productId: shared.id, quantity: 4 }],
        TEST_ACTOR,
      );
      await attachProductComponents(
        ctx.db,
        loser.id,
        [
          { productId: shared.id, quantity: 4 },
          { productId: only.id, quantity: 1 },
        ],
        TEST_ACTOR,
      );

      const preview = await previewMergeProducts(ctx.db, {
        keepId: keeper.id,
        mergeIds: [loser.id],
      });
      expect(preview.blockers).toEqual([]);
      const previewed = new Map(preview.changes.map((c) => [c.code, c.total]));
      expect(previewed.get("repoint-or-dedupe-identical-component")).toBe(1);
      expect(previewed.get("dedupe-identical-component")).toBe(1);

      const summary = await mergeProducts(
        ctx.db,
        { keepId: keeper.shortcode, mergeIds: [loser.shortcode] },
        TEST_ACTOR,
      );

      expect(summary.componentsMoved).toBe(1);
      expect(summary.componentsDeduped).toBe(1);
      expect((await componentCodes(keeper.id)).sort()).toEqual(
        [shared.shortcode, only.shortcode].sort(),
      );
      // Deduping must not double the quantity — the two rows said the same thing.
      expect(await componentQuantity(keeper.id, shared.shortcode)).toBe(4);
    });

    it("refuses when the two kits disagree on how many of the shared part", async () => {
      const keeper = await seedProduct("Keeper Set", { model: "CONF-1" });
      const loser = await seedProduct("Loser Set", { model: "CONF-1" });
      const shared = await seedProduct("Contested Bit", { model: "CONF-3" });
      await attachProductComponents(
        ctx.db,
        keeper.id,
        [{ productId: shared.id, quantity: 4 }],
        TEST_ACTOR,
      );
      await attachProductComponents(
        ctx.db,
        loser.id,
        [{ productId: shared.id, quantity: 3 }],
        TEST_ACTOR,
      );

      const preview = await previewMergeProducts(ctx.db, {
        keepId: keeper.id,
        mergeIds: [loser.id],
      });
      expect(preview.blockers.map((b) => b.code)).toContain(
        "block-component-quantity-mismatch",
      );

      await expect(
        mergeProducts(
          ctx.db,
          { keepId: keeper.shortcode, mergeIds: [loser.shortcode] },
          TEST_ACTOR,
        ),
      ).rejects.toThrow(/different quantities/);

      // Whole merge rolled back — neither list was silently rewritten.
      expect(await componentQuantity(keeper.id, shared.shortcode)).toBe(4);
      expect(await componentQuantity(loser.id, shared.shortcode)).toBe(3);
    });

    it("carries a deliberate stockTracked: false onto a survivor that has none", async () => {
      const keeper = await seedProduct("Undecided Kit", { model: "TRACK-1" });
      const loser = await seedProduct("Reviewed Kit", {
        model: "TRACK-1",
        stockTracked: false,
      });

      const summary = await mergeProducts(
        ctx.db,
        { keepId: keeper.shortcode, mergeIds: [loser.shortcode] },
        TEST_ACTOR,
      );

      // `false` is a decision ("reviewed, no shelf claim"), not an absent value:
      // the fill-never-overwrite carry has to treat it as a donor.
      expect(summary.carriedFields).toContain("stockTracked");
      const [survivor] = await getDb(ctx.db)
        .select({ stockTracked: product.stockTracked })
        .from(product)
        .where(eq(product.id, keeper.id))
        .limit(1);
      expect(survivor?.stockTracked).toBe(false);
    });
  });

  /**
   * `ProductUnitMapping` has no unique index, so nothing in the database would
   * have refused these — the write path is the only place the duplicate can be
   * stopped, which is exactly why these are integration rather than unit tests.
   */
  describe("conversion edges", () => {
    it("moves an edge the survivor does not state", async () => {
      const keeper = await seedProduct("Bagged Onions, organic", {
        model: "ON-KEEP",
        unitMappings: [
          {
            a: { value: 1, unit: "ml" },
            b: { value: 0.92, unit: "g" },
            source: null,
          },
        ],
      });
      const loser = await seedProduct("Bagged Onions, 32 oz", {
        model: "ON-KEEP",
        unitMappings: [
          {
            a: { value: 1, unit: "each" },
            b: { value: 32, unit: "oz" },
            source: null,
          },
        ],
      });

      const summary = await mergeProducts(
        ctx.db,
        { keepId: keeper.shortcode, mergeIds: [loser.shortcode] },
        TEST_ACTOR,
      );

      expect(summary.unitMappingsMoved).toBe(1);
      expect(summary.unitMappingsDiscarded).toEqual([]);
      expect(await liveUnitMappings(keeper.id)).toHaveLength(2);
    });
  });
});
