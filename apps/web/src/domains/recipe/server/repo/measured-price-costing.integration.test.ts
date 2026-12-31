import type { ProductShortcode } from "@cubby/schemas/identifiers";
import { ingredientWithFoodLeanOut } from "@cubby/schemas/ingredient";
import { toStoredTotals } from "@cubby/schemas/nutrition";
import { QueryClient } from "@tanstack/react-query";
import { and, eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";
import { z } from "zod";

import { getIngredientsByIDs } from "~/domains/ingredient/server/repo/ingredient-with-food";
import {
  inventoryValuationBasis,
  loadPublishedInventoryValuations,
} from "~/domains/inventory/server/repo/valuation";
import { unitMappingColumns } from "~/domains/product/server/repo/unit-mappings";
import { getRecipesForCosting } from "~/domains/recipe/server/repo/crud";
import { loadRecipeCostingData } from "~/entity/hooks/load-recipe-costing-data";
import { ingredient as ingredientOps } from "~/integrations/tanstack-query/generated/domains/ingredient.gen";
import { computeRecipeCosting } from "~/lib/recipe-costing";
import { getRecipeIngredientName } from "~/lib/recipe-graph";
import { getDb } from "~/server/db/helpers/core";
import { productUnitMappings, recipe } from "~/server/db/schema";
import { entityKernelContextSchema } from "~/server/entity-kernel/adapter";
import { entityCommandSchema } from "~/server/entity-kernel/contracts";
import { executeEntity } from "~/server/entity-kernel/execute";
import { publicFieldEnvelopeRows } from "~/server/generic/derived/repo/public-read";
import { drainFixtureDerivedWrites } from "~/server/testing/derived-refresh";
import {
  createIngredientFixture,
  createInventoryFixture,
  createLocationFixture,
  createProductFixture,
  createRecipeFixture,
  ingredientRef,
  makeExpenseInput,
  makeLocationInput,
  makeProductInput,
  makeRecipeInput,
} from "~/server/testing/repo.fixtures";
import { createTestRequestContext } from "~/server/testing/request-context";

describe("measured (by-weight / non-each) prices across recipe costing and inventory", () => {
  const ctx = withTestDb();

  const kernelContext = () =>
    entityKernelContextSchema.parse(
      createTestRequestContext(ctx.db, {
        auth: { userId: ctx.actor.userId },
      }),
    );

  const kernel = (command: unknown) =>
    executeEntity(kernelContext(), entityCommandSchema.parse(command));

  const createWeighedExpense = async (
    productCode: ProductShortcode,
    {
      name,
      cost,
      quantity,
      unit,
      date = "2026-04-01",
    }: {
      name: string;
      cost: number;
      quantity: number;
      unit: "g" | "kg" | "lb" | "oz";
      date?: string;
    },
  ) =>
    z.object({ item: z.object({ id: z.string() }) }).parse(
      await kernel({
        action: "create",
        entity: "expense",
        data: makeExpenseInput({
          name,
          productId: productCode,
          date,
          cost,
          productQuantity: quantity,
          productQuantityUnit: unit,
        }),
      }),
    ).item.id;

  const createSavedPrice = async (
    productCode: string,
    {
      price,
      amount,
      seenOn = "2026-04-01",
      estimated = false,
    }: {
      price: number;
      amount: { value: number; unit: string };
      seenOn?: string;
      estimated?: boolean;
    },
  ) =>
    z.object({ item: z.object({ id: z.string() }) }).parse(
      await kernel({
        action: "create",
        entity: "price",
        data: {
          productId: productCode,
          vendorId: null,
          seenOn,
          price,
          amount,
          estimated,
          sourceUrl: null,
        },
      }),
    ).item.id;

  const storedTotalsFor = async (
    recipeId: Parameters<typeof getRecipesForCosting>[1][number],
  ) => {
    await drainFixtureDerivedWrites(ctx.db);
    const [row] = await getDb(ctx.db)
      .select({ totals: recipe.totals })
      .from(recipe)
      .where(eq(recipe.id, recipeId));
    return row?.totals ?? null;
  };

  it("(a)-(d) prices recipes from weighed receipts, saved non-each Prices, paid-over-saved precedence, and live receipt edit/delete", async () => {
    // (a) Weighed receipt only ($6 for 2 lb = $3/lb; recipe needs 8 oz = $1.50).
    const ingA = await createIngredientFixture(
      ctx.db,
      { name: "Synthetic squash" },
      ctx.actor,
    );
    const prodA = await createProductFixture(
      ctx.db,
      makeProductInput({
        name: "Synthetic bulk squash",
        ingredientId: ingA.id,
      }),
      ctx.actor,
    );
    const recipeA = await createRecipeFixture(
      ctx.db,
      makeRecipeInput({
        name: "Synthetic roasted squash",
        sections: [
          {
            name: "Main",
            ingredients: [
              ingredientRef(ingA.id, { amounts: [{ value: 8, unit: "oz" }] }),
            ],
          },
        ],
      }),
      ctx.actor,
    );

    const receiptA = await createWeighedExpense(prodA.id, {
      name: "Synthetic squash purchase",
      cost: 6,
      quantity: 2,
      unit: "lb",
    });
    expect((await storedTotalsFor(recipeA.entityId))?.cost).toMatchObject({
      status: "complete",
      lower: 1.5,
      coverage: { covered: 1, total: 1 },
    });

    // (d) Editing the weighed receipt from $3/lb ($6/2 lb) to $4/lb ($8/2 lb)
    // refreshes the stored recipe total through the real capture/drain path.
    await kernel({
      action: "update",
      entity: "expense",
      id: receiptA,
      data: { cost: 8 },
    });
    expect((await storedTotalsFor(recipeA.entityId))?.cost).toMatchObject({
      status: "complete",
      lower: 2,
      coverage: { covered: 1, total: 1 },
    });

    // Deleting that weighed receipt clears the recipe cost back to unavailable.
    await kernel({
      action: "delete",
      entity: "expense",
      ids: [receiptA],
    });
    expect((await storedTotalsFor(recipeA.entityId))?.cost).toMatchObject({
      status: "unavailable",
    });

    // (b) Saved "5 lb" Price only ($15 for 5 lb = $3/lb; recipe needs 2.5 lb = $7.50).
    const ingB = await createIngredientFixture(
      ctx.db,
      { name: "Synthetic potatoes" },
      ctx.actor,
    );
    const prodB = await createProductFixture(
      ctx.db,
      makeProductInput({
        name: "Synthetic 5 lb potato sack",
        ingredientId: ingB.id,
      }),
      ctx.actor,
    );
    const recipeB = await createRecipeFixture(
      ctx.db,
      makeRecipeInput({
        name: "Synthetic mashed potatoes",
        sections: [
          {
            name: "Main",
            ingredients: [
              ingredientRef(ingB.id, {
                amounts: [{ value: 2.5, unit: "lb" }],
              }),
            ],
          },
        ],
      }),
      ctx.actor,
    );
    await createSavedPrice(prodB.id, {
      price: 15,
      amount: { value: 5, unit: "lb" },
    });
    expect((await storedTotalsFor(recipeB.entityId))?.cost).toMatchObject({
      status: "complete",
      lower: 7.5,
      coverage: { covered: 1, total: 1 },
    });

    // (c) Both saved Price ($15/5 lb = $3/lb) and paid weighed receipt ($10/2 lb = $5/lb):
    // consumption averages both prices: ($3/lb + $5/lb) / 2 = $4/lb * 2.5 lb = $10.00.
    await createWeighedExpense(prodB.id, {
      name: "Synthetic potato receipt",
      cost: 10,
      quantity: 2,
      unit: "lb",
    });
    expect((await storedTotalsFor(recipeB.entityId))?.cost).toMatchObject({
      status: "complete",
      lower: 10,
      coverage: { covered: 1, total: 1 },
    });
  });

  it("(e)-(f) matches browser calculation (loadRecipeCostingData + lib/recipe-costing) and preserves totals when replacing a money conversion with an equal Price", async () => {
    const ing = await createIngredientFixture(
      ctx.db,
      { name: "Synthetic berries" },
      ctx.actor,
    );
    const prod = await createProductFixture(
      ctx.db,
      makeProductInput({
        name: "Synthetic loose berries",
        ingredientId: ing.id,
      }),
      ctx.actor,
    );
    // Seed a legacy stored money row directly — the write API refuses new ones,
    // while reading/replacing already-stored rows stays supported.
    const legacy = {
      a: { value: 1, unit: "lb" },
      b: { value: 4, unit: "dollar" },
    };
    const [legacyRow] = await getDb(ctx.db)
      .insert(productUnitMappings)
      .values({
        productId: prod.entityId,
        ...unitMappingColumns(legacy),
        source: "manual",
      })
      .returning({ id: productUnitMappings.id });
    const stored = { ...legacy, id: legacyRow!.id, source: "manual" };
    const saveMappings = (unitMappings: unknown[]) =>
      kernel({
        action: "update",
        entity: "product",
        id: prod.id,
        data: { unitMappings },
      });
    // Resending the untouched row (including with a spoofed label-nutrition
    // source) keeps the stored row frozen and lets other conversions change;
    // adding or altering a money row is refused.
    const serving = {
      a: { value: 1, unit: "serving" },
      b: { value: 40, unit: "g" },
      source: null,
    };
    await saveMappings([stored, serving]);
    await saveMappings([{ ...stored, source: "label nutrition" }, serving]);
    const [storedAfterSpoof] = await getDb(ctx.db)
      .select({ source: productUnitMappings.source })
      .from(productUnitMappings)
      .where(eq(productUnitMappings.id, stored.id));
    expect(storedAfterSpoof?.source).toBe("manual");

    const refusal = /Record a Price/;
    await expect(
      saveMappings([{ ...stored, b: { value: 5, unit: "dollar" } }]),
    ).rejects.toThrow(refusal);
    await expect(
      saveMappings([{ ...stored, b: { value: 400, unit: "cents" } }]),
    ).rejects.toThrow(refusal);
    await expect(
      saveMappings([stored, { ...legacy, source: null }]),
    ).rejects.toThrow(refusal);
    await expect(
      saveMappings([
        stored,
        { ...legacy, id: crypto.randomUUID(), source: null },
      ]),
    ).rejects.toThrow(refusal);
    await expect(
      saveMappings([
        stored,
        {
          a: { value: 1, unit: "lb" },
          b: { value: 4, unit: "dollar " },
          source: null,
        },
      ]),
    ).rejects.toThrow(refusal);
    await expect(
      kernel({
        action: "create",
        entity: "product",
        data: makeProductInput({
          name: "Synthetic refused money product",
          unitMappings: [{ ...legacy, source: null }],
        }),
      }),
    ).rejects.toThrow(refusal);

    // Physical row edited into a money row is also refused.
    const [servingRow] = await getDb(ctx.db)
      .select({ id: productUnitMappings.id })
      .from(productUnitMappings)
      .where(
        and(
          eq(productUnitMappings.productId, prod.entityId),
          eq(productUnitMappings.aUnit, "serving"),
        ),
      );
    await expect(
      saveMappings([
        stored,
        {
          id: servingRow!.id,
          a: { value: 1, unit: "serving" },
          b: { value: 2, unit: "dollar" },
          source: null,
        },
      ]),
    ).rejects.toThrow(refusal);
    const rec = await createRecipeFixture(
      ctx.db,
      makeRecipeInput({
        name: "Synthetic berry bowl",
        sections: [
          {
            name: "Main",
            ingredients: [
              ingredientRef(ing.id, { amounts: [{ value: 8, unit: "oz" }] }),
            ],
          },
        ],
      }),
      ctx.actor,
    );

    // (f) Stored money conversion (1 lb = $4) -> 8 oz = $2.00.
    const beforeReplacement = await storedTotalsFor(rec.entityId);
    expect(beforeReplacement?.cost).toMatchObject({
      status: "complete",
      lower: 2,
      coverage: { covered: 1, total: 1 },
    });

    // Replace stored money conversion with an equal saved Price ($4 / 1 lb).
    await kernel({
      action: "update",
      entity: "product",
      id: prod.id,
      data: { unitMappings: [] },
    });
    await createSavedPrice(prod.id, {
      price: 4,
      amount: { value: 1, unit: "lb" },
    });

    const afterReplacement = await storedTotalsFor(rec.entityId);
    expect(afterReplacement?.cost).toEqual(beforeReplacement?.cost);

    // (e) Browser calculation (`loadRecipeCostingData` + `computeRecipeCosting`)
    // matches the server's stored `recipe.totals` for the same recipe.
    const [recipeGraph] = await getRecipesForCosting(ctx.db, [rec.entityId]);
    expect(recipeGraph).toBeDefined();
    const publicIngredients = await publicFieldEnvelopeRows({
      db: ctx.db,
      entity: "ingredient",
      schema: ingredientWithFoodLeanOut,
      rows: await getIngredientsByIDs(ctx.db, kernelContext().usdaClient, [
        ing.entityId,
      ]),
    });
    const queryClient = new QueryClient();
    queryClient.setQueryData(
      ingredientOps.getManyByIDs.queryKey({ ids: [ing.id] }),
      publicIngredients,
    );
    const { ingMap, recipeMap } = await loadRecipeCostingData(
      [recipeGraph!],
      queryClient,
    );
    const browserCosting = computeRecipeCosting(
      [recipeGraph!],
      ingMap,
      getRecipeIngredientName,
      recipeMap,
    ).get(recipeGraph!.id);
    expect(browserCosting).toBeDefined();
    expect(toStoredTotals(browserCosting!.totals.estimates)).toEqual(
      afterReplacement,
    );
  });

  it("(g) leaves inventory acquisition valuation unchanged while filling in and refreshing replacement value from a by-weight Price", async () => {
    const shelf = await createLocationFixture(
      ctx.db,
      makeLocationInput({ name: "Synthetic produce drawer" }),
      ctx.actor,
    );
    const prod = await createProductFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic bulk pears" }),
      ctx.actor,
    );
    const entry = await createInventoryFixture(
      ctx.db,
      {
        productId: prod.id,
        locationId: shelf.id,
        amount: { value: 8, unit: "oz" },
        placement: "stock",
      },
      ctx.actor,
    );

    const priceId = await createSavedPrice(prod.id, {
      price: 6,
      amount: { value: 1, unit: "lb" },
    });
    await drainFixtureDerivedWrites(ctx.db);

    const firstPublished = (
      await loadPublishedInventoryValuations(ctx.db, [entry.entityId])
    ).get(entry.entityId);
    expect(firstPublished?.value).toBeNull();
    expect(inventoryValuationBasis(firstPublished?.evidence)).toEqual({
      valuationBasis: null,
      replacementValue: 3,
    });

    // Updating the by-weight Price refreshes the inventory valuation snapshot through capture/drain.
    await kernel({
      action: "update",
      entity: "price",
      id: priceId,
      data: { price: 8 },
    });
    await drainFixtureDerivedWrites(ctx.db);

    const updatedPublished = (
      await loadPublishedInventoryValuations(ctx.db, [entry.entityId])
    ).get(entry.entityId);
    expect(updatedPublished?.value).toBeNull();
    expect(inventoryValuationBasis(updatedPublished?.evidence)).toEqual({
      valuationBasis: null,
      replacementValue: 4,
    });
  });

  it("keeps stored money rows frozen across bulk collection patches and allows editing to physical or deleting", async () => {
    const prod = await createProductFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic legacy priced product" }),
      ctx.actor,
    );
    const [emptySourceRow, nullSourceRow] = await getDb(ctx.db)
      .insert(productUnitMappings)
      .values([
        {
          productId: prod.entityId,
          ...unitMappingColumns({
            a: { value: 1, unit: "lb" },
            b: { value: 4, unit: "dollar" },
          }),
          source: "",
        },
        {
          productId: prod.entityId,
          ...unitMappingColumns({
            a: { value: 1, unit: "oz" },
            b: { value: 25, unit: "cents" },
          }),
          source: null,
        },
      ])
      .returning({ id: productUnitMappings.id });

    // Bulk collection patch normalizes stored `source: ""` to `null` through
    // `wireValue`; the frozen money rows stay untouched while the new physical
    // conversion is added.
    await kernel({
      action: "bulkUpdate",
      entity: "product",
      ids: [prod.id],
      data: {
        unitMappings: [
          {
            op: "add",
            key: { a: { value: 1, unit: "serving" } },
            value: { b: { value: 40, unit: "g" }, source: null },
          },
        ],
      },
    });
    const afterBulk = await getDb(ctx.db)
      .select()
      .from(productUnitMappings)
      .where(eq(productUnitMappings.productId, prod.entityId));
    expect(afterBulk).toHaveLength(3);
    expect(afterBulk.find((r) => r.id === emptySourceRow!.id)?.source).toBe("");
    expect(
      afterBulk.find((r) => r.id === nullSourceRow!.id)?.source,
    ).toBeNull();
    expect(afterBulk.find((r) => r.aUnit === "serving")).toMatchObject({
      aValue: 1,
      bValue: 40,
      bUnit: "g",
    });

    // Untouched resend with null source passes; editing one legacy money row
    // into a physical conversion replaces it; omitting the other deletes it.
    await kernel({
      action: "update",
      entity: "product",
      id: prod.id,
      data: {
        unitMappings: [
          {
            id: emptySourceRow!.id,
            a: { value: 1, unit: "lb" },
            b: { value: 4, unit: "dollar" },
            source: null,
          },
          {
            id: nullSourceRow!.id,
            a: { value: 1, unit: "oz" },
            b: { value: 25, unit: "cents" },
            source: null,
          },
        ],
      },
    });
    const afterUntouched = await getDb(ctx.db)
      .select()
      .from(productUnitMappings)
      .where(eq(productUnitMappings.productId, prod.entityId));
    expect(afterUntouched).toHaveLength(2);
    expect(
      afterUntouched.find((r) => r.id === emptySourceRow!.id)?.source,
    ).toBe("");
    expect(
      afterUntouched.find((r) => r.id === nullSourceRow!.id)?.source,
    ).toBeNull();

    await kernel({
      action: "update",
      entity: "product",
      id: prod.id,
      data: {
        unitMappings: [
          {
            id: emptySourceRow!.id,
            a: { value: 1, unit: "lb" },
            b: { value: 454, unit: "g" },
            source: "manual",
          },
        ],
      },
    });
    const afterReplace = await getDb(ctx.db)
      .select()
      .from(productUnitMappings)
      .where(eq(productUnitMappings.productId, prod.entityId));
    expect(afterReplace).toEqual([
      expect.objectContaining({
        id: emptySourceRow!.id,
        aValue: 1,
        aUnit: "lb",
        bValue: 454,
        bUnit: "g",
        source: "manual",
      }),
    ]);
  });
});
