import type { ProductCategoryShortcode } from "@cubby/schemas/identifiers";
import { rawProductCategoryOut } from "@cubby/schemas/product-category-raw-read";
import { testEntityId, testShortcode } from "@cubby/schemas/testing";
import { eq, inArray, sql } from "drizzle-orm";
import {
  taxonomyId,
  taxonomyShortcode,
} from "tooling/test/product-category-fixtures";
import { expectStatementBudget } from "tooling/test/statement-budget";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { createExpense } from "~/domains/expense/server/repo/crud";
import { effectiveInventoryTagPresets } from "~/domains/inventory/server/repo/tag-presets";
import { createProductCategoryOptionsReader } from "~/server/ai/fields/registry";
import { holdFieldsValues } from "~/server/ai/fields/repo/field-decisions";
import { getDb } from "~/server/db/helpers/core";
import {
  product as productTable,
  productCategory,
  project,
} from "~/server/db/schema";
import { insertPayloadWithIdentity } from "~/server/entity-kernel/repo/entity-identity-writer";
import { hierarchyDescendantsSql } from "~/server/generic/list/repo/hierarchy";
import { deleteThroughKernel } from "~/server/testing/entity-kernel";
import {
  createProductIdentityFixture,
  makeExpenseInput,
  makeProductInput,
} from "~/server/testing/repo.fixtures";

import {
  createProductCategory,
  readProductCategory,
  productCategoryScaffold,
  listProductCategoryTreeOptions,
  loadCategorySummaries,
  resolveProductCategory,
  updateProductCategory,
} from "./product-category";

const ctx = withTestDb();

describe("product category hierarchy", () => {
  it("attributes an inherited spending-category block to the category that set it", async () => {
    const base = {
      spendingCategoryId: null,
      aliases: [],
      description: null,
      sortOrder: 0,
      feature: null,
    };
    const { output: parent } = await createProductCategory(
      ctx.db,
      {
        ...base,
        name: "Synthetic category with explicit block",
        parentId: taxonomyShortcode("tools"),
        spendingCategoryMode: "blocked",
      },
      ctx.actor,
    );
    const { output: child } = await createProductCategory(
      ctx.db,
      {
        ...base,
        name: "Synthetic inheriting category",
        parentId: parent.id,
        spendingCategoryMode: "inherit",
      },
      ctx.actor,
    );
    const readResolution = async (id: ProductCategoryShortcode) =>
      (await readProductCategory(ctx.db, id))?.fieldResolutions
        ?.effectiveSpendingCategory;

    expect(await readResolution(parent.id)).toMatchObject({
      mode: "none",
      source: "Set on this category",
      value: null,
    });
    expect(await readResolution(child.id)).toMatchObject({
      mode: "inherit",
      value: null,
      sourceEntity: {
        entityKind: "productCategory",
        entityId: parent.id,
        name: parent.name,
      },
    });
  });

  it("persists stock tag decisions and resolves suggestions per descendant", async () => {
    const apparel = taxonomyShortcode("apparel");
    await updateProductCategory(
      ctx.db,
      apparel,
      { inventoryTagPresets: ["Seasonal care", "For donation"] },
      ctx.actor,
    );
    const createCategory = (
      name: string,
      parentId: ProductCategoryShortcode,
      inventoryTagPresets: string[],
      hiddenInventoryTagPresets: string[],
    ) =>
      createProductCategory(
        ctx.db,
        {
          spendingCategoryId: null,
          spendingCategoryMode: "inherit",
          name,
          aliases: [],
          description: null,
          parentId,
          sortOrder: 0,
          feature: null,
          inventoryTagPresets,
          hiddenInventoryTagPresets,
        },
        ctx.actor,
      );
    const group = await createCategory(
      "Synthetic stock tag group",
      apparel,
      [" Check   seams ", "Check seams"],
      ["Needs tailoring", "Seasonal care"],
    );
    const leaf = await createCategory(
      "Synthetic stock tag leaf",
      group.output.id,
      ["Needs tailoring", "For donation"],
      [" For  donation "],
    );
    expect(await readProductCategory(ctx.db, group.output.id)).toMatchObject({
      inventoryTagPresets: ["Check seams"],
      hiddenInventoryTagPresets: ["Needs tailoring", "Seasonal care"],
    });

    const apparelId = taxonomyId("apparel");
    const booksId = taxonomyId("books");
    const toolsId = taxonomyId("tools");
    const missingId = testEntityId(
      "productCategory",
      "00000000-0000-4000-8000-000000000099",
    );
    const presets = await effectiveInventoryTagPresets(ctx.db, [
      apparelId,
      group.entityId,
      leaf.entityId,
      booksId,
      toolsId,
      missingId,
    ]);
    expect(presets.get(apparelId)).toEqual({
      tagPresets: [
        "Seasonal care",
        "For donation",
        "Needs tailoring",
        "Needs cleaning",
        "To discard",
      ],
      hiddenTagPresets: [],
    });
    expect(presets.get(group.entityId)).toEqual({
      tagPresets: [
        "Check seams",
        "For donation",
        "Needs cleaning",
        "To discard",
      ],
      hiddenTagPresets: ["Needs tailoring", "Seasonal care"],
    });
    expect(presets.get(leaf.entityId)).toEqual({
      tagPresets: [
        "Needs tailoring",
        "Check seams",
        "Needs cleaning",
        "To discard",
      ],
      hiddenTagPresets: ["For donation", "Seasonal care"],
    });
    expect(presets.get(booksId)).toEqual({
      tagPresets: ["To read", "To lend", "To discard"],
      hiddenTagPresets: [],
    });
    expect(presets.get(toolsId)).toEqual({
      tagPresets: ["Needs repair", "To discard"],
      hiddenTagPresets: [],
    });
    expect(presets.has(missingId)).toBe(false);

    await updateProductCategory(
      ctx.db,
      leaf.output.id,
      { inventoryTagPresets: [], hiddenInventoryTagPresets: [] },
      ctx.actor,
    );
    expect(await readProductCategory(ctx.db, leaf.output.id)).toMatchObject({
      inventoryTagPresets: [],
      hiddenInventoryTagPresets: [],
    });
    expect(
      (await effectiveInventoryTagPresets(ctx.db, [leaf.entityId])).get(
        leaf.entityId,
      ),
    ).toEqual(presets.get(group.entityId));
  });

  it("counts live products across a subtree and reports the inherited feature", async () => {
    const group = await createProductCategory(
      ctx.db,
      {
        spendingCategoryId: null,
        spendingCategoryMode: "inherit",
        name: "Counted group",
        aliases: [],
        description: null,
        parentId: taxonomyShortcode("tools"),
        sortOrder: 0,
        feature: null,
      },
      ctx.actor,
    );
    const type = await createProductCategory(
      ctx.db,
      {
        spendingCategoryId: null,
        spendingCategoryMode: "inherit",
        name: "Counted type",
        aliases: [],
        description: null,
        parentId: group.output.id,
        sortOrder: 0,
        feature: null,
      },
      ctx.actor,
    );
    await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Group product", categoryId: group.output.id }),
      ctx.actor,
    );
    await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Type product", categoryId: type.output.id }),
      ctx.actor,
    );
    const removed = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Removed product", categoryId: type.output.id }),
      ctx.actor,
    );
    await getDb(ctx.db)
      .update(productTable)
      .set({ deletedAt: new Date() })
      .where(eq(productTable.id, removed.entityId));

    const { data } = await productCategoryScaffold.read(ctx.db, {
      filters: {},
      sorts: [],
      pagination: { pageIndex: 0, pageSize: 500 },
    });
    const listed = new Map(
      data.map((row) => [row.id, rawProductCategoryOut.parse(row)]),
    );
    expect(listed.get(type.output.id)?.productCount).toBe(1);
    expect(listed.get(group.output.id)?.productCount).toBe(2);
    expect(
      listed.get(taxonomyShortcode("tools"))?.productCount,
    ).toBeGreaterThanOrEqual(2);
    expect(
      listed.get(taxonomyShortcode("tools"))?.fieldResolutions?.feature,
    ).toMatchObject({ mode: "explicit", value: "tools", fallbackValue: null });

    const detail = await readProductCategory(ctx.db, type.output.id);
    expect(detail?.productCount).toBe(1);
    expect(detail?.feature).toBeNull();
    expect(detail?.effectiveFeature).toBe("tools");
    const summary = (await loadCategorySummaries(ctx.db, [type.entityId])).get(
      type.entityId,
    );
    expect(detail?.path).toEqual(summary?.path);
    expect(detail?.effectiveFeature).toEqual(summary?.feature);
    expect(detail?.fieldResolutions?.feature).toMatchObject({
      mode: "inherit",
      value: "tools",
      sourceEntity: {
        entityKind: "productCategory",
        entityId: taxonomyShortcode("tools"),
      },
    });
  });

  it("preserves permanent feature intent and resolves live ancestry after moves", async () => {
    // Feature bindings are globally unique; reserve these seeded bindings for this fixture.
    await getDb(ctx.db)
      .update(productCategory)
      .set({ feature: null })
      .where(
        inArray(productCategory.feature, ["books", "tools", "electronics"]),
      );
    const create = (
      name: string,
      feature: "books" | "tools" | "electronics" | null,
      parentId: ProductCategoryShortcode | null = null,
    ) =>
      createProductCategory(
        ctx.db,
        {
          spendingCategoryId: null,
          spendingCategoryMode: "inherit",
          name,
          aliases: [],
          description: null,
          parentId,
          sortOrder: 0,
          feature,
        },
        ctx.actor,
      );
    const parent = await create("Synthetic feature parent", "books");
    const otherParent = await create(
      "Synthetic alternate parent",
      "electronics",
    );
    const child = await create(
      "Synthetic feature child",
      "tools",
      parent.output.id,
    );
    const inheriting = await create(
      "Synthetic inherited child",
      null,
      parent.output.id,
    );
    const read = () => readProductCategory(ctx.db, child.output.id);
    expect((await read())?.fieldResolutions?.feature).toMatchObject({
      mode: "explicit",
      storedValue: "tools",
      value: "tools",
      fallbackValue: "books",
      matchesFallback: false,
      canReset: false,
    });
    for (const feature of ["books", null] as const) {
      await expect(
        updateProductCategory(ctx.db, child.output.id, { feature }, ctx.actor),
      ).rejects.toThrow(
        "A category behavior binding cannot be cleared or replaced",
      );
      const afterRejected = await read();
      expect(afterRejected?.feature).toBe("tools");
      expect(afterRejected?.effectiveFeature).toBe("tools");
    }
    await updateProductCategory(
      ctx.db,
      child.output.id,
      { parentId: otherParent.output.id },
      ctx.actor,
    );
    expect((await read())?.fieldResolutions?.feature).toMatchObject({
      mode: "explicit",
      value: "tools",
      fallbackValue: "electronics",
      canReset: false,
    });
    const inheritedBooks = await readProductCategory(
      ctx.db,
      inheriting.output.id,
    );
    expect(inheritedBooks?.fieldResolutions?.feature).toMatchObject({
      mode: "inherit",
      storedValue: null,
      value: "books",
      canReset: false,
      sourceEntity: { entityId: parent.output.id },
    });
    expect(inheritedBooks?.effectiveFeature).toBe("books");
    await updateProductCategory(
      ctx.db,
      inheriting.output.id,
      { parentId: otherParent.output.id },
      ctx.actor,
    );
    expect(
      (await readProductCategory(ctx.db, inheriting.output.id))
        ?.fieldResolutions?.feature,
    ).toMatchObject({
      mode: "inherit",
      value: "electronics",
      sourceEntity: { entityId: otherParent.output.id },
    });
    await updateProductCategory(
      ctx.db,
      child.output.id,
      { parentId: null },
      ctx.actor,
    );
    expect((await read())?.fieldResolutions?.feature).toMatchObject({
      mode: "explicit",
      value: "tools",
      fallbackValue: null,
      canReset: false,
    });
    expect(
      (await readProductCategory(ctx.db, inheriting.output.id))
        ?.effectiveFeature,
    ).toBe("electronics");
    // Legacy deleted ancestry must never remain an effective source.
    await getDb(ctx.db)
      .update(productCategory)
      .set({ deletedAt: new Date() })
      .where(eq(productCategory.id, otherParent.entityId));
    expect(
      (await readProductCategory(ctx.db, inheriting.output.id))
        ?.fieldResolutions?.feature,
    ).toMatchObject({
      mode: "inherit",
      value: null,
      fallbackValue: null,
      sourceEntity: null,
      canReset: false,
    });
    expect(
      (await readProductCategory(ctx.db, inheriting.output.id))
        ?.effectiveFeature,
    ).toBeNull();
  });

  // Failure modes: an ancestor's default skips a nearer decision; a
  // category's own decision is lost or cannot be reset to inherit; an
  // all-undecided chain invents a value; deleting the source keeps it effective.
  it("inherits stock tracking from the nearest decided ancestor and resets to inherit", async () => {
    const create = (
      name: string,
      stockTracked: boolean | null,
      parentId: ProductCategoryShortcode | null = null,
    ) =>
      createProductCategory(
        ctx.db,
        {
          spendingCategoryId: null,
          spendingCategoryMode: "inherit",
          name,
          aliases: [],
          description: null,
          parentId,
          sortOrder: 0,
          feature: null,
          stockTracked,
        },
        ctx.actor,
      );
    const root = await create("Synthetic untracked root", false);
    const group = await create(
      "Synthetic inheriting group",
      null,
      root.output.id,
    );
    const tracked = await create(
      "Synthetic tracked type",
      true,
      group.output.id,
    );
    const inheriting = await create(
      "Synthetic inheriting type",
      null,
      group.output.id,
    );
    const undecided = await create("Synthetic undecided root", null);
    const resolution = async (id: ProductCategoryShortcode) =>
      (await readProductCategory(ctx.db, id))?.fieldResolutions?.stockTracked;

    expect(await resolution(root.output.id)).toMatchObject({
      mode: "explicit",
      storedValue: false,
      value: false,
      fallbackValue: null,
      sourceEntity: null,
      canReset: true,
    });
    expect(await resolution(group.output.id)).toMatchObject({
      mode: "inherit",
      storedValue: null,
      value: false,
      fallbackValue: false,
      sourceEntity: { entityKind: "productCategory", entityId: root.output.id },
      canReset: false,
    });
    expect(await resolution(tracked.output.id)).toMatchObject({
      mode: "explicit",
      storedValue: true,
      value: true,
      fallbackValue: false,
      matchesFallback: false,
      canReset: true,
    });
    expect(await resolution(inheriting.output.id)).toMatchObject({
      mode: "inherit",
      value: false,
      sourceEntity: { entityId: root.output.id },
    });
    expect(await resolution(undecided.output.id)).toMatchObject({
      mode: "inherit",
      value: null,
      fallbackValue: null,
      sourceEntity: null,
    });

    // The editor keeps the stored intent; reset returns the type to its
    // ancestor's default.
    expect(
      (await readProductCategory(ctx.db, tracked.output.id))?.stockTracked,
    ).toBe(true);
    await updateProductCategory(
      ctx.db,
      tracked.output.id,
      { stockTracked: null },
      ctx.actor,
    );
    expect(await resolution(tracked.output.id)).toMatchObject({
      mode: "inherit",
      value: false,
      sourceEntity: { entityId: root.output.id },
    });

    // A deleted ancestor never remains an effective source.
    await getDb(ctx.db)
      .update(productCategory)
      .set({ deletedAt: new Date() })
      .where(eq(productCategory.id, root.entityId));
    expect(await resolution(inheriting.output.id)).toMatchObject({
      mode: "inherit",
      value: null,
      sourceEntity: null,
    });
  });

  // Clients print this text (`display.detailLabelPath`) instead of joining
  // the path nodes themselves.
  it("words the root-first path for the detail read", async () => {
    const root = await createProductCategory(
      ctx.db,
      {
        spendingCategoryId: null,
        spendingCategoryMode: "inherit",
        name: "Labelled root",
        aliases: [],
        description: null,
        parentId: null,
        sortOrder: 0,
        feature: null,
      },
      ctx.actor,
    );
    const group = await createProductCategory(
      ctx.db,
      {
        spendingCategoryId: null,
        spendingCategoryMode: "inherit",
        name: "Labelled group",
        aliases: [],
        description: null,
        parentId: root.output.id,
        sortOrder: 0,
        feature: null,
      },
      ctx.actor,
    );

    const detail = await readProductCategory(ctx.db, group.output.id);

    expect(detail?.pathLabel).toBe("Labelled root / Labelled group");
  });

  it("returns a root-first path and rejects a cycle or fourth level", async () => {
    const root = await createProductCategory(
      ctx.db,
      {
        spendingCategoryId: null,
        spendingCategoryMode: "inherit",
        name: "Custom root",
        aliases: [],
        description: null,
        parentId: null,
        sortOrder: 0,
        feature: null,
      },
      ctx.actor,
    );
    const group = await createProductCategory(
      ctx.db,
      {
        spendingCategoryId: null,
        spendingCategoryMode: "inherit",
        name: "Custom group",
        aliases: [],
        description: null,
        parentId: root.output.id,
        sortOrder: 0,
        feature: null,
      },
      ctx.actor,
    );
    const type = await createProductCategory(
      ctx.db,
      {
        spendingCategoryId: null,
        spendingCategoryMode: "inherit",
        name: "Custom type",
        aliases: [],
        description: null,
        parentId: group.output.id,
        sortOrder: 0,
        feature: null,
      },
      ctx.actor,
    );

    const readOptions = createProductCategoryOptionsReader(ctx.db);
    const [options, siblingOptions] = await expectStatementBudget(
      () => Promise.all([readOptions(), readOptions()]),
      { statements: 2, parameters: 2 },
    );
    expect(siblingOptions).toBe(options);
    const option = options.find((item) => item.id === type.output.id);
    expect(option?.path.map((part) => part.name)).toEqual([
      "Custom root",
      "Custom group",
      "Custom type",
    ]);

    await expect(
      updateProductCategory(
        ctx.db,
        root.output.id,
        { parentId: type.output.id },
        ctx.actor,
      ),
    ).rejects.toThrow("descendants");
    await expect(
      createProductCategory(
        ctx.db,
        {
          spendingCategoryId: null,
          spendingCategoryMode: "inherit",
          name: "Too deep",
          aliases: [],
          description: null,
          parentId: type.output.id,
          sortOrder: 0,
          feature: null,
        },
        ctx.actor,
      ),
    ).rejects.toThrow("at most 3 levels");

    const destinationRoot = await createProductCategory(
      ctx.db,
      {
        spendingCategoryId: null,
        spendingCategoryMode: "inherit",
        name: "Destination root",
        aliases: [],
        description: null,
        parentId: null,
        sortOrder: 0,
        feature: null,
      },
      ctx.actor,
    );
    const destinationGroup = await createProductCategory(
      ctx.db,
      {
        spendingCategoryId: null,
        spendingCategoryMode: "inherit",
        name: "Destination group",
        aliases: [],
        description: null,
        parentId: destinationRoot.output.id,
        sortOrder: 0,
        feature: null,
      },
      ctx.actor,
    );
    await expect(
      updateProductCategory(
        ctx.db,
        group.output.id,
        { parentId: destinationGroup.output.id },
        ctx.actor,
      ),
    ).rejects.toThrow("at most 3 levels");

    const descendants = await getDb(ctx.db).execute<{ id: string }>(sql`
      SELECT "id"::text AS "id" FROM "ProductCategory"
      WHERE "id" IN ${hierarchyDescendantsSql("productCategory", [root.entityId])}
      ORDER BY "id"
    `);
    expect(descendants.rows).toHaveLength(3);

    await updateProductCategory(
      ctx.db,
      root.output.id,
      { name: "Renamed custom root" },
      ctx.actor,
    );
    const renamed = (await listProductCategoryTreeOptions(ctx.db)).find(
      (item) => item.id === type.output.id,
    );
    expect(renamed?.path).toEqual([
      { id: root.output.id, name: "Renamed custom root" },
      { id: group.output.id, name: "Custom group" },
      { id: type.output.id, name: "Custom type" },
    ]);
  });

  it("keeps a nested binding permanent and rejects duplicate feature bindings", async () => {
    // A bound category nests under another tree (Tools › Tool consumables)
    // and keeps its own feature rather than inheriting the parent's.
    const nested = await updateProductCategory(
      ctx.db,
      taxonomyShortcode("tool-consumables"),
      { parentId: taxonomyShortcode("tools") },
      ctx.actor,
    );
    expect(nested.output.feature).toBe("tool-consumables");
    const option = (await listProductCategoryTreeOptions(ctx.db)).find(
      (item) => item.id === nested.output.id,
    );
    expect(option?.feature).toBe("tool-consumables");

    await expect(
      deleteThroughKernel(ctx.db, ctx.actor, "productCategory", [
        taxonomyShortcode("tool-consumables"),
      ]),
    ).rejects.toThrow("behavior binding");
    await expect(
      updateProductCategory(
        ctx.db,
        taxonomyShortcode("tool-consumables"),
        { feature: null },
        ctx.actor,
      ),
    ).rejects.toThrow("behavior binding");
    await expect(
      deleteThroughKernel(ctx.db, ctx.actor, "productCategory", [
        taxonomyShortcode("food"),
      ]),
    ).rejects.toThrow("behavior binding");

    await expect(
      createProductCategory(
        ctx.db,
        {
          spendingCategoryId: null,
          spendingCategoryMode: "inherit",
          name: "Second food root",
          aliases: [],
          description: null,
          parentId: null,
          sortOrder: 0,
          feature: "food",
        },
        ctx.actor,
      ),
    ).rejects.toMatchObject({
      cause: { constraint: "ProductCategory_feature_live_unique" },
    });
  });

  it("rejects moving food or ISBN subtrees away from their evidence roots", async () => {
    const foodType = await createProductCategory(
      ctx.db,
      {
        spendingCategoryId: null,
        spendingCategoryMode: "inherit",
        name: "Evidence food type",
        aliases: [],
        description: null,
        parentId: taxonomyShortcode("food"),
        sortOrder: 0,
        feature: null,
      },
      ctx.actor,
    );
    const bookType = await createProductCategory(
      ctx.db,
      {
        spendingCategoryId: null,
        spendingCategoryMode: "inherit",
        name: "Evidence book type",
        aliases: [],
        description: null,
        parentId: taxonomyShortcode("books"),
        sortOrder: 0,
        feature: null,
      },
      ctx.actor,
    );
    const unboundRoot = await createProductCategory(
      ctx.db,
      {
        spendingCategoryId: null,
        spendingCategoryMode: "inherit",
        name: "Unbound evidence destination",
        aliases: [],
        description: null,
        parentId: null,
        sortOrder: 0,
        feature: null,
      },
      ctx.actor,
    );
    await createProductIdentityFixture(
      ctx.db,
      makeProductInput({
        name: "Food evidence category product",
        categoryId: foodType.output.id,
        fdc_id: 880001,
      }),
      ctx.actor,
    );
    await createProductIdentityFixture(
      ctx.db,
      makeProductInput({
        name: "ISBN evidence category product",
        categoryId: bookType.output.id,
        barcode: "9780306406157",
      }),
      ctx.actor,
    );

    await expect(
      updateProductCategory(
        ctx.db,
        foodType.output.id,
        { parentId: unboundRoot.output.id },
        ctx.actor,
      ),
    ).rejects.toThrow("would invalidate an assigned Product");
    await expect(
      updateProductCategory(
        ctx.db,
        bookType.output.id,
        { parentId: unboundRoot.output.id },
        ctx.actor,
      ),
    ).rejects.toThrow("would invalidate an assigned Product");
  });

  it("refuses a food move that would remove an inherited household trade", async () => {
    const foodType = await createProductCategory(
      ctx.db,
      {
        spendingCategoryId: null,
        spendingCategoryMode: "inherit",
        name: "Inherited trade food type",
        aliases: [],
        description: null,
        parentId: taxonomyShortcode("food"),
        sortOrder: 0,
        feature: null,
      },
      ctx.actor,
    );
    const destination = await createProductCategory(
      ctx.db,
      {
        spendingCategoryId: null,
        spendingCategoryMode: "inherit",
        name: "Inherited trade destination",
        aliases: [],
        description: null,
        parentId: null,
        sortOrder: 0,
        feature: null,
      },
      ctx.actor,
    );
    await getDb(ctx.db).transaction(async (tx) => {
      const held = holdFieldsValues(
        "project",
        {
          shortcode: testShortcode("project", "PRJ-HSHD"),
          name: "Household project",
          defaultTrade: "building",
        } satisfies typeof project.$inferInsert,
        "create",
      );
      const row = await insertPayloadWithIdentity(
        tx,
        project,
        "project",
        held.values,
      );
      await held.settle(tx, ctx.actor, row.id);
    });
    const product = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({
        name: "Food product with inherited trade",
        categoryId: foodType.output.id,
      }),
      ctx.actor,
    );
    await createExpense(
      ctx.db,
      makeExpenseInput({
        name: "Food principal inheriting household trade",
        productId: product.id,
        trade: null,
      }),
      ctx.actor,
    );

    await expect(
      updateProductCategory(
        ctx.db,
        foodType.output.id,
        { parentId: destination.output.id },
        ctx.actor,
      ),
    ).rejects.toMatchObject({ reason: "CONSTRAINT_VIOLATION" });

    const persisted = (await listProductCategoryTreeOptions(ctx.db)).find(
      (item) => item.id === foodType.output.id,
    );
    expect(persisted?.path.map((part) => part.id)).toEqual([
      taxonomyShortcode("food"),
      foodType.output.id,
    ]);
  });

  it("blocks assigning products to groupOnly categories and refuses toggling while products remain", async () => {
    const group = await createProductCategory(
      ctx.db,
      {
        spendingCategoryId: null,
        spendingCategoryMode: "inherit",
        name: "Group Only Parent",
        aliases: [],
        description: null,
        parentId: taxonomyShortcode("tools"),
        sortOrder: 0,
        feature: null,
        groupOnly: true,
      },
      ctx.actor,
    );
    expect(group.output.groupOnly).toBe(true);

    const leaf = await createProductCategory(
      ctx.db,
      {
        spendingCategoryId: null,
        spendingCategoryMode: "inherit",
        name: "Assignable Tool Leaf",
        aliases: [],
        description: null,
        parentId: group.output.id,
        sortOrder: 0,
        feature: null,
      },
      ctx.actor,
    );
    expect(leaf.output.groupOnly).toBe(false);

    // Direct assignment on product create is refused.
    await expect(
      createProductIdentityFixture(
        ctx.db,
        makeProductInput({
          name: "Blocked Group Tool",
          categoryId: group.output.id,
        }),
        ctx.actor,
      ),
    ).rejects.toMatchObject({ reason: "CONSTRAINT_VIOLATION" });

    // Creating under the child leaf succeeds.
    const item = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({
        name: "Assignable Leaf Tool",
        categoryId: leaf.output.id,
      }),
      ctx.actor,
    );

    // Toggling groupOnly on the leaf while a product is assigned is refused.
    await expect(
      updateProductCategory(
        ctx.db,
        leaf.output.id,
        { groupOnly: true },
        ctx.actor,
      ),
    ).rejects.toMatchObject({ reason: "CONSTRAINT_VIOLATION" });

    // Once the product moves away, toggling groupOnly succeeds.
    await getDb(ctx.db)
      .update(productTable)
      .set({ categoryId: null })
      .where(eq(productTable.id, item.entityId));

    const updatedLeaf = await updateProductCategory(
      ctx.db,
      leaf.output.id,
      { groupOnly: true },
      ctx.actor,
    );
    expect(updatedLeaf.output.groupOnly).toBe(true);

    // resolveProductCategory refuses explicit groupOnly target and skips groupOnly feature roots.
    await expect(
      resolveProductCategory(ctx.db, group.entityId, null),
    ).rejects.toMatchObject({ reason: "CONSTRAINT_VIOLATION" });

    await getDb(ctx.db)
      .update(productCategory)
      .set({ groupOnly: true })
      .where(eq(productCategory.shortcode, taxonomyShortcode("books")));
    expect(await resolveProductCategory(ctx.db, null, "books")).toBeNull();
  });
});
