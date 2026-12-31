import { entityFieldEnvelopeSchemas } from "@cubby/schemas/entity-field-envelopes";
import { fieldValueOf } from "@cubby/schemas/field-envelope";
import { fieldResolutionSchema } from "@cubby/schemas/field-resolution";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { ingredientWithFoodLeanOut } from "@cubby/schemas/ingredient";
import { eq } from "drizzle-orm";
import { createRepoEntity } from "tooling/factories/repo";
import { taxonomyShortcode } from "tooling/test/product-category-fixtures";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";
import { z } from "zod";

import {
  getCostingIngredientsByIDsLean,
  getIngredientsByIDs,
} from "~/domains/ingredient/server/repo/ingredient-with-food";
import { loadInventoryValuationFacts } from "~/domains/inventory/server/repo/valuation";
import { recordPrice } from "~/domains/price/server/repo/price";
import { ingredientUnitPrices } from "~/lib/price-mapping-utils";
import { averagePricesOf, measuredPricesOf } from "~/lib/unit-price-format";
import { getDb, withTransaction } from "~/server/db/helpers/core";
import { expense, product as productTable, purchase } from "~/server/db/schema";
import { entityKernelContextSchema } from "~/server/entity-kernel/adapter";
import { entityCommandSchema } from "~/server/entity-kernel/contracts";
import { entityBrowserMutationCommandSchema } from "~/server/entity-kernel/contracts";
import { executeEntity } from "~/server/entity-kernel/execute";
import { publicFieldEnvelopeRows } from "~/server/generic/derived/repo/public-read";
import { loadEntityProvenanceGraph } from "~/server/generic/field-explanation/operations/entity-provenance-graph";
import { explainField } from "~/server/generic/field-explanation/operations/field-explanation.server";
import { bindShortcodeResolver } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { drainStoredDerived } from "~/server/testing/background-queue";
import { drainFixtureDerivedWrites } from "~/server/testing/derived-refresh";
import {
  createProductIdentityFixture,
  listProductsFixture,
  makeExpenseInput,
  makeLocationInput,
  makeProductInput,
} from "~/server/testing/repo.fixtures";
import { createTestRequestContext } from "~/server/testing/request-context";

import { productScaffold, readProduct } from "./crud";
import {
  snapshotEffectivePrices,
  syncChangedEffectivePrices,
} from "./price-sync";
import {
  loadAveragePrices,
  loadMeasuredPrices,
  loadProductPaidPrices,
  loadProductPriceObservations,
  loadProductPriceSum,
} from "./pricing";
import { attachProductComponents } from "./product-components";

const priceRead = z.object({
  price: z.number().nullable(),
  pricing: z.object({
    effectivePrice: z.number().nullable(),
    derivedPrice: z.number().nullable(),
  }),
  fieldResolutions: z.object({ price: fieldResolutionSchema }),
});

// Failure modes: equal explicit values lose assignment intent; edit baselines
// receive a derived value; reset changes Expense money; detail/list disagree;
// missing history invents a price or a single aggregate-source record.
describe("Product valuation price resolution on canonical reads", () => {
  const ctx = withTestDb();

  // An unknown-cost historical acquisition (null cost, no date) carries a
  // quantity but no price: it must never become a price sample or dilute the
  // unit price of the priced lines beside it.
  it("never derives a price from an unknown-cost undated acquisition", async () => {
    const product = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic historical acquisition" }),
      ctx.actor,
    );
    await createRepoEntity(
      ctx,
      "expense",
      makeExpenseInput({
        name: "Synthetic historical stock",
        cost: null,
        date: null,
        productId: product.id,
        productQuantity: 6,
      }),
    );
    const only = priceRead.parse(await readProduct(ctx.db, product.id));
    expect(only.pricing).toEqual({ effectivePrice: null, derivedPrice: null });
    const pending = await listProductsFixture(
      ctx.db,
      { ids: [product.id], pricePresenceFilter: "none" },
      [],
      { pageIndex: 0, pageSize: 50 },
    );
    expect(pending.data).toEqual([]);
    expect(pending.unresolvedCount).toBe(1);
    await drainStoredDerived(ctx.db);
    const unpriced = await listProductsFixture(
      ctx.db,
      { pricePresenceFilter: "none" },
      [],
      { pageIndex: 0, pageSize: 50 },
    );
    expect(unpriced.data.map((row) => row.id)).toContain(product.id);

    await createRepoEntity(
      ctx,
      "expense",
      makeExpenseInput({
        name: "Synthetic priced purchase",
        cost: 20,
        productId: product.id,
        productQuantity: 4,
      }),
    );
    const pendingPrice = priceRead.parse(await readProduct(ctx.db, product.id));
    expect(pendingPrice.pricing.derivedPrice).toBeNull();
    await drainStoredDerived(ctx.db);
    const mixed = priceRead.parse(await readProduct(ctx.db, product.id));
    expect(mixed.pricing.derivedPrice).toBe(5);
    expect(
      await loadProductPaidPrices(
        ctx.db,
        await bindShortcodeResolver("product").all(ctx.db, [product.id]),
      ),
    ).toEqual([expect.objectContaining({ costMinor: 2000, quantity: 4 })]);
  });

  // A by-weight line (0.41 lb) is a legitimate fractional acquisition; its
  // unit count must survive detail and list reads without rounding.
  it("reads a fractional acquisition quantity without rounding", async () => {
    const product = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic by-weight cheese" }),
      ctx.actor,
    );
    await createRepoEntity(
      ctx,
      "expense",
      makeExpenseInput({
        name: "Synthetic cheese by weight",
        cost: 10.25,
        productId: product.id,
        productQuantity: 0.41,
      }),
    );
    await drainStoredDerived(ctx.db);
    const detail = await readProduct(ctx.db, product.id);
    expect(
      await loadProductPaidPrices(
        ctx.db,
        await bindShortcodeResolver("product").all(ctx.db, [product.id]),
      ),
    ).toEqual([expect.objectContaining({ costMinor: 1025, quantity: 0.41 })]);
    expect(detail?.pricing).toMatchObject({
      knownUnitCount: 0.41,
      derivedPrice: 25,
    });
    const list = await listProductsFixture(
      ctx.db,
      { nameFilter: "Synthetic by-weight cheese" },
      [],
      { pageIndex: 0, pageSize: 50 },
    );
    expect(list.data.map((row) => row.pricing.knownUnitCount)).toEqual([0.41]);
  });

  it("derives from expenses over saved prices, falls back to saved prices, and ignores retired price edits", async () => {
    const product = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({
        name: "Synthetic resolution clamp",
      }),
      ctx.actor,
    );
    const saved = await recordPrice(
      ctx.db,
      {
        productId: product.id,
        vendorId: null,
        seenOn: "2026-04-10",
        price: 8,
        amount: { value: 1, unit: "each" },
        estimated: false,
        sourceUrl: null,
        note: "Shelf tag",
      },
      ctx.actor,
    );
    const context = entityKernelContextSchema.parse(
      createTestRequestContext(ctx.db, { auth: { userId: ctx.actor.userId } }),
    );
    const read = async () => {
      await drainStoredDerived(ctx.db);
      const detail = priceRead.parse(await readProduct(ctx.db, product.id));
      const list = await listProductsFixture(ctx.db, {}, [], {
        pageIndex: 0,
        pageSize: 50,
      });
      const row = list.data.find((candidate) => candidate.id === product.id);
      expect(priceRead.parse(row)).toEqual(detail);
      const deferred = await productScaffold.read(ctx.db, {
        filters: { ids: [product.id] },
        sorts: [],
        pagination: { pageIndex: 0, pageSize: 50 },
        projection: Object.keys(priceRead.shape),
      });
      expect(deferred.data).toHaveLength(1);
      expect(priceRead.parse(deferred.data[0])).toEqual(detail);
      return detail;
    };
    const fromSaved = await read();
    expect(fromSaved.price).toBeNull();
    expect(fromSaved.pricing.effectivePrice).toBe(8);
    expect(fromSaved.fieldResolutions.price).toEqual({
      mode: "inherit",
      storedValue: null,
      value: 8,
      fallbackValue: 8,
      source: "saved price",
      sourceEntity: {
        entityKind: "price",
        entityId: saved.output.id,
        name: null,
      },
      fallbackSource: {
        entityKind: "price",
        entityId: saved.output.id,
        name: null,
      },
      matchesFallback: false,
      canReset: false,
      assignmentAllowed: true,
    });
    const savedExplanation = await explainField(context, {
      entityKind: "product",
      entityId: product.id,
      field: "price",
      surface: "list",
    });
    expect(savedExplanation.envelope.result).toMatchObject({
      kind: "cached",
      decision: {
        outcome: { kind: "value", value: 8 },
        provenance: {
          kind: "inherited",
          source: { entityKind: "price", entityId: saved.output.id },
        },
      },
    });
    expect(savedExplanation.sources).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          label: "Best saved Price",
          value: expect.objectContaining({ id: saved.output.id, price: 8 }),
        }),
      ]),
    );

    await createRepoEntity(
      ctx,
      "expense",
      makeExpenseInput({
        name: "Synthetic quantified clamp purchase",
        date: "2026-04-12",
        cost: 20,
        productId: product.id,
        productQuantity: 4,
      }),
    );
    const derived = await read();
    expect(derived.pricing.effectivePrice).toBe(5);
    expect(derived.fieldResolutions.price).toEqual({
      mode: "inherit",
      storedValue: null,
      value: 5,
      fallbackValue: 5,
      source: "average paid per item",
      sourceEntity: null,
      fallbackSource: null,
      matchesFallback: false,
      canReset: false,
      assignmentAllowed: true,
    });
    const explanation = await explainField(context, {
      entityKind: "product",
      entityId: product.id,
      field: "price",
      surface: "list",
    });
    expect(explanation.envelope.result).toMatchObject({
      kind: "cached",
      decision: {
        outcome: { kind: "value", value: 5 },
        provenance: { kind: "computed" },
      },
    });
    expect(explanation.sources).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          label: "Weighted acquisition cost",
          value: 20,
        }),
        expect.objectContaining({
          label: "Weighted acquired units",
          value: 4,
        }),
      ]),
    );

    // An older client still sending `price` in an update is a safe no-op.
    await executeEntity(
      context,
      entityBrowserMutationCommandSchema.parse({
        action: "update",
        entity: "product",
        id: product.id,
        data: { price: 99 },
      }),
    );
    expect((await read()).pricing.effectivePrice).toBe(5);

    const missing = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic unpriced clamp" }),
      ctx.actor,
    );
    expect(
      priceRead.parse(await readProduct(ctx.db, missing.id)).fieldResolutions
        .price,
    ).toEqual({
      mode: "inherit",
      storedValue: null,
      value: null,
      fallbackValue: null,
      source: "no valuation price",
      sourceEntity: null,
      fallbackSource: null,
      matchesFallback: false,
      canReset: false,
      assignmentAllowed: true,
    });
  });

  it("falls back to the best saved Price (including $0), lets purchases win, and names the Price in explanation and provenance", async () => {
    const context = entityKernelContextSchema.parse(
      createTestRequestContext(ctx.db, { auth: { userId: ctx.actor.userId } }),
    );
    const kernel = (command: unknown) =>
      executeEntity(context, entityCommandSchema.parse(command));
    const savePrice = async (
      productCode: string,
      dollars: number,
      overrides: Record<string, unknown> = {},
    ) =>
      z.object({ item: z.object({ id: z.string() }) }).parse(
        await kernel({
          action: "create",
          entity: "price",
          data: {
            productId: productCode,
            vendorId: null,
            seenOn: "2026-03-10",
            price: dollars,
            amount: { value: 1, unit: "each" },
            estimated: false,
            sourceUrl: null,
            ...overrides,
          },
        }),
      ).item.id;

    const seller = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Corner Market",
    });
    const item = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic saved-price grinder" }),
      ctx.actor,
    );

    // Non-each Prices are ignored.
    await savePrice(item.id, 9, {
      seenOn: "2026-06-01",
      amount: { value: 500, unit: "g" },
    });
    await drainFixtureDerivedWrites(ctx.db);
    expect((await readProduct(ctx.db, item.id))?.pricing).toMatchObject({
      effectivePrice: null,
      derivedPrice: null,
      recordedPrice: null,
      source: "none",
    });

    // Newer estimate is used when no real Price exists.
    const estimateId = await savePrice(item.id, 30, {
      seenOn: "2026-06-01",
      estimated: true,
    });
    await drainFixtureDerivedWrites(ctx.db);
    const estimatedRead = await readProduct(ctx.db, item.id);
    expect(estimatedRead?.pricing).toMatchObject({
      effectivePrice: 30,
      derivedPrice: null,
      source: "derived",
      recordedPrice: {
        id: estimateId,
        price: 30,
        estimated: true,
        seller: null,
      },
    });
    expect(estimatedRead?.fieldResolutions?.price).toMatchObject({
      value: 30,
      fallbackValue: 30,
      source: "saved price estimate",
      sourceEntity: { entityKind: "price", entityId: estimateId, name: null },
    });
    const estimatedGraph = await loadEntityProvenanceGraph(context, {
      entity: "product",
      id: parseShortcodeFor("product", item.id),
      pageSize: 20,
    });
    expect(
      estimatedGraph.facts.find((fact) => fact.id === "unit-price"),
    ).toMatchObject({
      effectiveValue: "$30",
      winningLayer: "policy",
      candidates: [
        expect.objectContaining({
          sourceLabel: "Saved price",
          status: "won",
          reason: "Estimate",
          entityRef: { entityKind: "price", entityId: estimateId },
        }),
      ],
    });

    // Older real Price beats the newer estimate; newest real wins; multi-pack divides by count.
    const olderRealId = await savePrice(item.id, 22, {
      seenOn: "2026-01-15",
      estimated: false,
      vendorId: seller.output.id,
    });
    await drainFixtureDerivedWrites(ctx.db);
    expect((await readProduct(ctx.db, item.id))?.pricing).toMatchObject({
      effectivePrice: 22,
      source: "derived",
      recordedPrice: {
        id: olderRealId,
        price: 22,
        estimated: false,
        seller: "Synthetic Corner Market",
      },
    });

    const newerRealId = await savePrice(item.id, 36, {
      seenOn: "2026-04-01",
      amount: { value: 2, unit: "each" },
      estimated: false,
      vendorId: seller.output.id,
    });
    await drainFixtureDerivedWrites(ctx.db);
    const savedRead = await readProduct(ctx.db, item.id);
    expect(savedRead?.pricing).toMatchObject({
      effectivePrice: 18,
      derivedPrice: null,
      source: "derived",
      recordedPrice: {
        id: newerRealId,
        price: 18,
        estimated: false,
        seller: "Synthetic Corner Market",
      },
    });
    expect(savedRead?.fieldResolutions?.price).toEqual({
      mode: "inherit",
      storedValue: null,
      value: 18,
      fallbackValue: 18,
      source: "saved price",
      sourceEntity: {
        entityKind: "price",
        entityId: newerRealId,
        name: "Synthetic Corner Market",
      },
      fallbackSource: {
        entityKind: "price",
        entityId: newerRealId,
        name: "Synthetic Corner Market",
      },
      matchesFallback: false,
      canReset: false,
      assignmentAllowed: true,
    });

    // Field explanation and provenance both name the saved Price as the winning source.
    const savedExplanation = await explainField(context, {
      entityKind: "product",
      entityId: item.id,
      field: "price",
      surface: "list",
    });
    expect(savedExplanation.envelope.result).toMatchObject({
      decision: {
        outcome: { kind: "value", value: 18 },
        provenance: {
          kind: "inherited",
          source: {
            entityKind: "price",
            entityId: newerRealId,
            name: "Synthetic Corner Market",
          },
        },
      },
    });

    const savedGraph = await loadEntityProvenanceGraph(context, {
      entity: "product",
      id: parseShortcodeFor("product", item.id),
      pageSize: 20,
    });
    expect(
      savedGraph.facts.find((fact) => fact.id === "unit-price"),
    ).toMatchObject({
      effectiveValue: "$18",
      winningLayer: "policy",
      candidates: [
        expect.objectContaining({
          sourceLabel: "Price at Synthetic Corner Market",
          status: "won",
          entityRef: { entityKind: "price", entityId: newerRealId },
        }),
      ],
    });

    // Deleting the newest real Price falls back to the older real Price.
    await kernel({
      action: "delete",
      entity: "price",
      ids: [newerRealId],
    });
    await drainFixtureDerivedWrites(ctx.db);
    expect((await readProduct(ctx.db, item.id))?.pricing).toMatchObject({
      effectivePrice: 22,
      source: "derived",
      recordedPrice: { id: olderRealId, price: 22 },
    });

    // A purchase beats the saved Price; provenance marks the saved Price overridden.
    await createRepoEntity(
      ctx,
      "expense",
      makeExpenseInput({
        name: "Synthetic grinder purchase",
        date: "2026-04-10",
        cost: 24,
        productId: item.id,
        productQuantity: 2,
      }),
    );
    await drainFixtureDerivedWrites(ctx.db);
    const boughtRead = await readProduct(ctx.db, item.id);
    expect(boughtRead?.pricing).toMatchObject({
      derivedPrice: 12,
      effectivePrice: 12,
      source: "derived",
      recordedPrice: { id: olderRealId, price: 22 },
    });
    expect(boughtRead?.fieldResolutions?.price).toMatchObject({
      value: 12,
      fallbackValue: 12,
      source: "average paid per item",
      sourceEntity: null,
      fallbackSource: null,
    });
    const boughtGraph = await loadEntityProvenanceGraph(context, {
      entity: "product",
      id: parseShortcodeFor("product", item.id),
      pageSize: 20,
    });
    const boughtPriceFact = boughtGraph.facts.find(
      (fact) => fact.id === "unit-price",
    );
    expect(boughtPriceFact?.winningLayer).toBe("order");
    expect(boughtPriceFact?.candidates).toContainEqual(
      expect.objectContaining({
        entityRef: { entityKind: "price", entityId: olderRealId },
        status: "overridden",
      }),
    );

    // A $0 saved Price gives effectivePrice 0 (free) and counts as priced.
    const freeItem = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic free pamphlet" }),
      ctx.actor,
    );
    const freePriceId = await savePrice(freeItem.id, 0, {
      seenOn: "2026-04-02",
    });
    await drainFixtureDerivedWrites(ctx.db);
    const freeRead = await readProduct(ctx.db, freeItem.id);
    expect(freeRead?.pricing).toMatchObject({
      effectivePrice: 0,
      derivedPrice: null,
      source: "derived",
      recordedPrice: { id: freePriceId, price: 0 },
    });
    expect(freeRead?.fieldResolutions?.price).toMatchObject({
      value: 0,
      fallbackValue: 0,
      source: "saved price",
      sourceEntity: { entityKind: "price", entityId: freePriceId },
    });
    const pricedList = await listProductsFixture(
      ctx.db,
      { ids: [freeItem.id], pricePresenceFilter: "has" },
      [],
      { pageIndex: 0, pageSize: 10 },
    );
    expect(pricedList.data.map((row) => row.id)).toEqual([freeItem.id]);

    // A share of a bought kit wins over the part's own saved Price.
    const kit = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic grinder kit" }),
      ctx.actor,
    );
    const part = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic grinder burr" }),
      ctx.actor,
    );
    await attachProductComponents(
      ctx.db,
      kit.entityId,
      [{ productId: part.entityId, quantity: 1 }],
      ctx.actor,
    );
    await createRepoEntity(
      ctx,
      "expense",
      makeExpenseInput({
        name: "Synthetic grinder kit purchase",
        date: "2026-03-01",
        cost: 10,
        productId: kit.id,
        productQuantity: 1,
      }),
    );
    const partPriceId = await savePrice(part.id, 30);
    await drainFixtureDerivedWrites(ctx.db);
    const partGraph = await loadEntityProvenanceGraph(context, {
      entity: "product",
      id: parseShortcodeFor("product", part.id),
      pageSize: 20,
    });
    const partFact = partGraph.facts.find((fact) => fact.id === "unit-price");
    expect(partFact?.candidates).toEqual([
      expect.objectContaining({
        sourceLabel: "Share of purchased kits",
        status: "won",
      }),
      expect.objectContaining({
        entityRef: { entityKind: "price", entityId: partPriceId },
        status: "overridden",
      }),
    ]);
  });

  it("derives paid and saved measured prices, excludes invalid lines, keeps per-each untouched, syncs weighed changes, and hydrates ingredient readers", async () => {
    const context = entityKernelContextSchema.parse(
      createTestRequestContext(ctx.db, { auth: { userId: ctx.actor.userId } }),
    );
    const kernel = (command: unknown) =>
      executeEntity(context, entityCommandSchema.parse(command));

    const seller = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Bulk Grocer",
    });
    const createdIngredient = z
      .object({ item: z.object({ id: z.string() }) })
      .parse(
        await kernel({
          action: "create",
          entity: "ingredient",
          data: { name: "Synthetic measured oats" },
        }),
      );
    const ingredientCode = parseShortcodeFor(
      "ingredient",
      createdIngredient.item.id,
    );
    const [ingredientEntityId] = await bindShortcodeResolver("ingredient").all(
      ctx.db,
      [ingredientCode],
    );
    if (!ingredientEntityId)
      throw new Error("Expected created ingredient internal id");
    const measuredOnly = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({
        name: "Synthetic weighed bulk oats",
        ingredientId: ingredientCode,
      }),
      ctx.actor,
    );

    // Mixed weighed units (oz, lb, kg, g) combine into one unrounded paid $/lb rate.
    // 8 oz = 0.5 lb ($3.50)
    // 1.5 lb = 1.5 lb ($10.50)
    // 1 kg = 2.2046226218487757 lb ($15.40)
    // 453.59237 g = 1.0 lb ($7.00)
    // Total cost = $36.40, total mass = 5.2046226218487757 lb, receiptCount = 4.
    const weighedLines: Array<{
      name: string;
      cost: number;
      qty: number;
      unit: "oz" | "lb" | "kg" | "g";
    }> = [
      { name: "Synthetic oz line", cost: 3.5, qty: 8, unit: "oz" },
      { name: "Synthetic lb line", cost: 10.5, qty: 1.5, unit: "lb" },
      { name: "Synthetic kg line", cost: 15.4, qty: 1, unit: "kg" },
      { name: "Synthetic g line", cost: 7.0, qty: 500, unit: "g" },
    ];
    const createdExpenseIds: string[] = [];
    for (const line of weighedLines) {
      const created = await createRepoEntity(
        ctx,
        "expense",
        makeExpenseInput({
          name: line.name,
          date: "2026-04-01",
          cost: line.cost,
          productId: measuredOnly.id,
          productQuantity: line.qty,
          productQuantityUnit: line.unit,
        }),
      );
      createdExpenseIds.push(created.entityId);
    }

    // Excluded weighed lines: cancelled purchase, deleted expense, future expense, credit, uncosted.
    const cancelledPurchase = await createRepoEntity(ctx, "purchase", {
      vendorId: seller.output.id,
      date: "2026-04-02",
    });
    await getDb(ctx.db)
      .update(purchase)
      .set({ lifecycleDisposition: "cancelled" })
      .where(eq(purchase.id, cancelledPurchase.entityId));
    await createRepoEntity(
      ctx,
      "expense",
      makeExpenseInput({
        name: "Synthetic cancelled weighed line",
        date: "2026-04-02",
        cost: 99,
        purchaseId: cancelledPurchase.output.id,
        productId: measuredOnly.id,
        productQuantity: 1,
        productQuantityUnit: "lb",
      }),
    );
    const deletedExpense = await createRepoEntity(
      ctx,
      "expense",
      makeExpenseInput({
        name: "Synthetic deleted weighed line",
        date: "2026-04-02",
        cost: 88,
        productId: measuredOnly.id,
        productQuantity: 1,
        productQuantityUnit: "lb",
      }),
    );
    await getDb(ctx.db)
      .update(expense)
      .set({ deletedAt: new Date() })
      .where(eq(expense.id, deletedExpense.entityId));
    await createRepoEntity(
      ctx,
      "expense",
      makeExpenseInput({
        name: "Synthetic future weighed line",
        date: "2026-04-02",
        cost: 77,
        future: true,
        productId: measuredOnly.id,
        productQuantity: 1,
        productQuantityUnit: "lb",
      }),
    );
    await createRepoEntity(
      ctx,
      "expense",
      makeExpenseInput({
        name: "Synthetic credit weighed line",
        date: "2026-04-02",
        cost: -12,
        productId: measuredOnly.id,
        productQuantity: -2,
        productQuantityUnit: "lb",
      }),
    );
    await createRepoEntity(
      ctx,
      "expense",
      makeExpenseInput({
        name: "Synthetic uncosted weighed line",
        date: null,
        cost: null,
        productId: measuredOnly.id,
        productQuantity: 3,
        productQuantityUnit: "lb",
      }),
    );

    // Saved non-each Prices: best row per unit (real beats newer estimate; newest real wins),
    // keeping original amount and price.
    await recordPrice(
      ctx.db,
      {
        productId: measuredOnly.id,
        vendorId: seller.output.id,
        seenOn: "2026-05-01",
        price: 12,
        amount: { value: 2, unit: "lb" },
        estimated: true,
        sourceUrl: null,
        note: "Newer estimate",
      },
      ctx.actor,
    );
    const winningLbPrice = await recordPrice(
      ctx.db,
      {
        productId: measuredOnly.id,
        vendorId: seller.output.id,
        seenOn: "2026-04-15",
        price: 5,
        amount: { value: 2, unit: "lb" },
        estimated: false,
        sourceUrl: null,
        note: "Real lb price",
      },
      ctx.actor,
    );
    await recordPrice(
      ctx.db,
      {
        productId: measuredOnly.id,
        vendorId: seller.output.id,
        seenOn: "2026-03-01",
        price: 9,
        amount: { value: 2, unit: "lb" },
        estimated: false,
        sourceUrl: null,
        note: "Older real lb price",
      },
      ctx.actor,
    );
    const winningGramPrice = await recordPrice(
      ctx.db,
      {
        productId: measuredOnly.id,
        vendorId: null,
        seenOn: "2026-04-20",
        price: 0.3,
        amount: { value: 100, unit: "g" },
        estimated: false,
        sourceUrl: null,
        note: "Sub-cent per gram",
      },
      ctx.actor,
    );

    // Service product with weighed line & saved non-each price still yields [].
    const serviceCategory = await createRepoEntity(ctx, "productCategory", {
      name: "Synthetic measured service category",
      feature: null,
      parentId: taxonomyShortcode("services"),
    });
    const serviceProduct = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({
        name: "Synthetic weighed service",
        categoryId: serviceCategory.output.id,
      }),
      ctx.actor,
    );
    await recordPrice(
      ctx.db,
      {
        productId: serviceProduct.id,
        vendorId: seller.output.id,
        seenOn: "2026-04-10",
        price: 10,
        amount: { value: 1, unit: "lb" },
        estimated: false,
        sourceUrl: null,
        note: null,
      },
      ctx.actor,
    );
    await createRepoEntity(
      ctx,
      "expense",
      makeExpenseInput({
        name: "Synthetic service weighed line",
        date: "2026-04-01",
        cost: 20,
        productId: serviceProduct.id,
        productQuantity: 2,
        productQuantityUnit: "lb",
      }),
    );

    // Count-line product: count lines stay untouched and per-each value is unchanged
    // even when a weighed line also exists on the same product.
    const mixedProduct = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic count and weighed oats" }),
      ctx.actor,
    );
    await createRepoEntity(
      ctx,
      "expense",
      makeExpenseInput({
        name: "Synthetic count bag",
        date: "2026-04-01",
        cost: 12,
        productId: mixedProduct.id,
        productQuantity: 2,
      }),
    );
    await createRepoEntity(
      ctx,
      "expense",
      makeExpenseInput({
        name: "Synthetic weighed bag",
        date: "2026-04-02",
        cost: 9,
        productId: mixedProduct.id,
        productQuantity: 3,
        productQuantityUnit: "lb",
      }),
    );

    await drainStoredDerived(ctx.db);

    const expectedMassLb = 0.5 + 1.5 + 1 / 0.45359237 + 500 / 453.59237;
    const expectedRate = 36.4 / expectedMassLb;

    const measuredMap = await loadMeasuredPrices(ctx.db, [
      measuredOnly.entityId,
      serviceProduct.entityId,
      mixedProduct.entityId,
    ]);
    const measuredEntries = measuredMap.get(measuredOnly.entityId) ?? [];
    expect(measuredEntries).toHaveLength(3);
    expect(measuredEntries[0]).toMatchObject({
      amount: { value: 1, unit: "lb" },
      basis: "paid",
      id: null,
      seller: null,
      seenOn: null,
      estimated: false,
      receiptCount: 4,
    });
    expect(measuredEntries[0]?.price).toBeCloseTo(expectedRate, 4);
    // Paid rate stays unrounded (not rounded to whole cents).
    expect(measuredEntries[0]?.price).not.toBe(
      Math.round((measuredEntries[0]?.price ?? 0) * 100) / 100,
    );
    // Saved rows ordered best-first (newest real g price 2026-04-20 before real lb price 2026-04-15).
    expect(measuredEntries[1]).toEqual({
      price: 0.3,
      amount: { value: 100, unit: "g" },
      basis: "saved",
      id: winningGramPrice.output.id,
      seller: null,
      seenOn: "2026-04-20",
      estimated: false,
      receiptCount: null,
    });
    expect(measuredEntries[2]).toEqual({
      price: 5,
      amount: { value: 2, unit: "lb" },
      basis: "saved",
      id: winningLbPrice.output.id,
      seller: "Synthetic Bulk Grocer",
      seenOn: "2026-04-15",
      estimated: false,
      receiptCount: null,
    });

    // Service product gives [].
    expect(measuredMap.get(serviceProduct.entityId)).toEqual([]);

    // Mixed product keeps count-only per-each valuation untouched ($12 / 2 = $6) while exposing weighed $3/lb.
    const mixedDetail = await readProduct(ctx.db, mixedProduct.id);
    expect(mixedDetail?.pricing).toMatchObject({
      effectivePrice: 6,
      derivedPrice: 6,
      knownUnitCount: 2,
      knownExpenseCount: 1,
    });
    expect(mixedDetail?.pricing.measuredPrices).toEqual([
      expect.objectContaining({
        price: 3,
        amount: { value: 1, unit: "lb" },
        basis: "paid",
        receiptCount: 1,
      }),
    ]);

    // Measured-only product: per-each price stays null and excluded from totals/filters,
    // while public Cost envelope shows the paid measured rate.
    const measuredDetail = entityFieldEnvelopeSchemas.product.detail.parse(
      (
        await executeEntity(context, {
          action: "get",
          entity: "product",
          id: measuredOnly.id,
          missing: "error",
        })
      ).item,
    );
    expect(fieldValueOf(measuredDetail.fields.price)).toBeNull();
    expect(fieldValueOf(measuredDetail.fields.cost)).toMatchObject({
      kind: "measured",
      unit: "lb",
      basis: "paid",
      receiptCount: 4,
      label: expect.stringMatching(/^\$\d+\.\d+ \/ lb$/),
    });
    expect(
      await loadProductPriceSum(
        ctx.db,
        eq(productTable.id, measuredOnly.entityId),
      ),
    ).toBe(0);
    const hasPriceFilter = await listProductsFixture(
      ctx.db,
      { ids: [measuredOnly.id], pricePresenceFilter: "has" },
      [],
      { pageIndex: 0, pageSize: 10 },
    );
    expect(hasPriceFilter.data).toEqual([]);

    // Main costing ingredient reader opts into evidence and returns measuredPrices even when value is null.
    const [costingIng] = await getCostingIngredientsByIDsLean(ctx.db, [
      ingredientEntityId,
    ]);
    expect(costingIng?.product).toHaveLength(1);
    expect(costingIng?.product[0]?.price).toBeNull();
    expect(costingIng?.product[0]?.pricing.effectivePrice).toBeNull();
    expect(costingIng?.product[0]?.measuredPrices).toHaveLength(3);

    // Public ingredient.getManyByIDs envelope exposes measuredPrices on nested product.fields.pricing.
    const publicIngredients = await publicFieldEnvelopeRows({
      db: ctx.db,
      entity: "ingredient",
      schema: ingredientWithFoodLeanOut,
      rows: await getIngredientsByIDs(ctx.db, context.usdaClient, [
        ingredientEntityId,
      ]),
    });
    const nestedProduct = publicIngredients[0]?.product[0];
    expect(nestedProduct).toBeDefined();
    expect(fieldValueOf(nestedProduct!.fields.price)).toBeNull();
    expect(
      fieldValueOf(nestedProduct!.fields.pricing)?.measuredPrices,
    ).toHaveLength(3);

    // price-sync detects a by-weight-only rate change ($3/lb -> $4/lb) even when per-each stays null.
    const syncProduct = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic price sync weighed item" }),
      ctx.actor,
    );
    const syncExpense = await createRepoEntity(
      ctx,
      "expense",
      makeExpenseInput({
        name: "Synthetic weighed sync line",
        date: "2026-04-05",
        cost: 3,
        productId: syncProduct.id,
        productQuantity: 1,
        productQuantityUnit: "lb",
      }),
    );
    const moved = await withTransaction(ctx.db, async (tx) => {
      const before = await snapshotEffectivePrices(tx, [syncProduct.entityId]);
      await tx
        .update(expense)
        .set({ cost: 400n })
        .where(eq(expense.id, syncExpense.entityId));
      return syncChangedEffectivePrices(tx, before);
    });
    expect(moved).toEqual([syncProduct.entityId]);

    const unchanged = await withTransaction(ctx.db, async (tx) => {
      const before = await snapshotEffectivePrices(tx, [syncProduct.entityId]);
      return syncChangedEffectivePrices(tx, before);
    });
    expect(unchanged).toEqual([]);
  });

  it("averages observations across direct purchases, kit shares, and saved Prices while keeping inventory valuation unchanged", async () => {
    const context = entityKernelContextSchema.parse(
      createTestRequestContext(ctx.db, { auth: { userId: ctx.actor.userId } }),
    );
    const seller = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Spice Market",
    });

    // (1) $4 for a 2 oz pack + $6 for 0.125 lb weighed + saved $48/lb on same seller & day -> 2 prices, $2.50/oz.
    //     Without a shared seller -> 3 prices, $2.67/oz.
    const sameSellerProduct = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({
        name: "Synthetic ground cumin",
        unitMappings: [
          {
            a: { value: 1, unit: "each" },
            b: { value: 2, unit: "oz" },
            source: null,
          },
        ],
      }),
      ctx.actor,
    );
    const noSellerProduct = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({
        name: "Synthetic ground coriander",
        unitMappings: [
          {
            a: { value: 1, unit: "each" },
            b: { value: 2, unit: "oz" },
            source: null,
          },
        ],
      }),
      ctx.actor,
    );
    const sellerPurchase = await createRepoEntity(ctx, "purchase", {
      vendorId: seller.output.id,
      date: "2026-04-10",
    });
    for (const [prod, purchaseId, priceVendorId] of [
      [sameSellerProduct, sellerPurchase.output.id, seller.output.id],
      [noSellerProduct, undefined, null],
    ] as const) {
      await createRepoEntity(
        ctx,
        "expense",
        makeExpenseInput({
          name: "Synthetic 2 oz jar",
          date: "2025-05-01",
          cost: 4,
          productId: prod.id,
          productQuantity: 1,
        }),
      );
      await createRepoEntity(
        ctx,
        "expense",
        makeExpenseInput({
          name: "Synthetic bulk refill",
          date: "2026-04-10",
          cost: 6,
          purchaseId,
          productId: prod.id,
          productQuantity: 0.125,
          productQuantityUnit: "lb",
        }),
      );
      await recordPrice(
        ctx.db,
        {
          productId: prod.id,
          vendorId: priceVendorId,
          price: 48,
          amount: { value: 1, unit: "lb" },
          seenOn: "2026-04-10",
          estimated: false,
          sourceUrl: null,
          note: null,
        },
        ctx.actor,
      );
    }
    await drainFixtureDerivedWrites(ctx.db);

    const obsMap = await loadProductPriceObservations(ctx.db, [
      sameSellerProduct.entityId,
      noSellerProduct.entityId,
    ]);
    expect(obsMap.get(sameSellerProduct.entityId)).toHaveLength(2);
    expect(obsMap.get(noSellerProduct.entityId)).toHaveLength(3);

    const [sameRow, noSellerRow] = await Promise.all([
      executeEntity(context, {
        action: "get",
        entity: "product",
        id: sameSellerProduct.id,
        missing: "error",
      }),
      executeEntity(context, {
        action: "get",
        entity: "product",
        id: noSellerProduct.id,
        missing: "error",
      }),
    ]);
    const sameDetail = entityFieldEnvelopeSchemas.product.detail.parse(
      sameRow.item,
    );
    const noSellerDetail = entityFieldEnvelopeSchemas.product.detail.parse(
      noSellerRow.item,
    );
    expect(fieldValueOf(sameDetail.fields.unitPriceDetailLabel)).toBe(
      "$2.50/oz · $0.088/g · average of 2",
    );
    expect(fieldValueOf(noSellerDetail.fields.unitPriceDetailLabel)).toBe(
      "$2.67/oz · $0.094/g · average of 3",
    );

    // (2) Direct $10 purchase plus kit shares of $2 and $6 -> average $6.
    const part = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic modular nozzle" }),
      ctx.actor,
    );
    const peerA = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic kit peer A" }),
      ctx.actor,
    );
    const peerB = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic kit peer B" }),
      ctx.actor,
    );
    const kitLow = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic value kit" }),
      ctx.actor,
    );
    const kitHigh = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic deluxe kit" }),
      ctx.actor,
    );
    await attachProductComponents(
      ctx.db,
      kitLow.entityId,
      [
        { productId: part.entityId, quantity: 1 },
        { productId: peerA.entityId, quantity: 1 },
      ],
      ctx.actor,
    );
    await attachProductComponents(
      ctx.db,
      kitHigh.entityId,
      [
        { productId: part.entityId, quantity: 1 },
        { productId: peerB.entityId, quantity: 1 },
      ],
      ctx.actor,
    );
    await createRepoEntity(
      ctx,
      "expense",
      makeExpenseInput({
        name: "Synthetic direct nozzle",
        date: "2026-01-10",
        cost: 10,
        productId: part.id,
        productQuantity: 1,
      }),
    );
    await createRepoEntity(
      ctx,
      "expense",
      makeExpenseInput({
        name: "Synthetic value kit order",
        date: "2026-02-10",
        cost: 4, // 2 equal components -> $2 share
        productId: kitLow.id,
        productQuantity: 1,
      }),
    );
    await createRepoEntity(
      ctx,
      "expense",
      makeExpenseInput({
        name: "Synthetic deluxe kit order",
        date: "2026-03-10",
        cost: 12, // 2 equal components -> $6 share
        productId: kitHigh.id,
        productQuantity: 1,
      }),
    );
    const partAvg = (await loadAveragePrices(ctx.db, [part.entityId])).get(
      part.entityId,
    );
    expect(partAvg).toEqual([
      { unit: "each", price: 6, count: 3, estimated: false },
    ]);

    // (3) 1 lb for $2 plus 3 lb for $12: inventory still values 1 lb at $3.50,
    //     while unit price averages $3/lb ($0.1875/oz).
    const bulkItem = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic bulk lentils" }),
      ctx.actor,
    );
    const createdShelf = z.object({ item: z.object({ id: z.string() }) }).parse(
      await executeEntity(
        context,
        entityCommandSchema.parse({
          action: "create",
          entity: "location",
          data: makeLocationInput({ name: "Synthetic pantry bin" }),
        }),
      ),
    );
    const shelfId = parseShortcodeFor("location", createdShelf.item.id);
    await createRepoEntity(
      ctx,
      "expense",
      makeExpenseInput({
        name: "Synthetic 1 lb lentils",
        date: "2026-03-01",
        cost: 2,
        productId: bulkItem.id,
        productQuantity: 1,
        productQuantityUnit: "lb",
      }),
    );
    await createRepoEntity(
      ctx,
      "expense",
      makeExpenseInput({
        name: "Synthetic 3 lb lentils",
        date: "2026-03-15",
        cost: 12,
        productId: bulkItem.id,
        productQuantity: 3,
        productQuantityUnit: "lb",
      }),
    );
    const createdInv = z.object({ item: z.object({ id: z.string() }) }).parse(
      await executeEntity(
        context,
        entityCommandSchema.parse({
          action: "create",
          entity: "inventory",
          data: {
            productId: bulkItem.id,
            locationId: shelfId,
            amount: { value: 1, unit: "lb" },
          },
        }),
      ),
    );
    const [invEntityId] = await bindShortcodeResolver("inventory").all(ctx.db, [
      parseShortcodeFor("inventory", createdInv.item.id),
    ]);
    if (!invEntityId) throw new Error("Expected created inventory id");
    await drainFixtureDerivedWrites(ctx.db);

    const valFacts = await loadInventoryValuationFacts(ctx.db, [
      {
        id: invEntityId,
        productId: bulkItem.entityId,
        amountValue: 1,
        amountUnit: "lb",
      },
    ]);
    expect(valFacts.get(invEntityId)?.evidence.replacementValue).toBe(3.5);
    const bulkAvg = (await loadAveragePrices(ctx.db, [bulkItem.entityId])).get(
      bulkItem.entityId,
    );
    expect(bulkAvg).toEqual([
      { unit: "lb", price: 3, count: 2, estimated: false },
    ]);
    const bulkDetail = entityFieldEnvelopeSchemas.product.detail.parse(
      (
        await executeEntity(context, {
          action: "get",
          entity: "product",
          id: bulkItem.id,
          missing: "error",
        })
      ).item,
    );
    expect(fieldValueOf(bulkDetail.fields.unitPriceDetailLabel)).toBe(
      "$0.188/oz · $0.00661/g · average of 2",
    );

    // (4) $2 and $6 quotes read $4 on both the Product and its Ingredient.
    const createdQuotedIng = z
      .object({ item: z.object({ id: z.string() }) })
      .parse(
        await executeEntity(
          context,
          entityCommandSchema.parse({
            action: "create",
            entity: "ingredient",
            data: { name: "Synthetic quoted herb" },
          }),
        ),
      );
    const quotedIngCode = parseShortcodeFor(
      "ingredient",
      createdQuotedIng.item.id,
    );
    const [quotedIngEntityId] = await bindShortcodeResolver("ingredient").all(
      ctx.db,
      [quotedIngCode],
    );
    if (!quotedIngEntityId) throw new Error("Expected created ingredient id");
    const quotedProduct = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({
        name: "Synthetic quoted herb pack",
        ingredientId: quotedIngCode,
      }),
      ctx.actor,
    );
    await recordPrice(
      ctx.db,
      {
        productId: quotedProduct.id,
        vendorId: null,
        price: 2,
        amount: { value: 1, unit: "each" },
        seenOn: "2026-04-01",
        estimated: false,
        sourceUrl: null,
        note: null,
      },
      ctx.actor,
    );
    await recordPrice(
      ctx.db,
      {
        productId: quotedProduct.id,
        vendorId: null,
        price: 6,
        amount: { value: 1, unit: "each" },
        seenOn: "2026-04-02",
        estimated: false,
        sourceUrl: null,
        note: null,
      },
      ctx.actor,
    );
    await drainFixtureDerivedWrites(ctx.db);

    const quotedProductDetail = entityFieldEnvelopeSchemas.product.detail.parse(
      (
        await executeEntity(context, {
          action: "get",
          entity: "product",
          id: quotedProduct.id,
          missing: "error",
        })
      ).item,
    );
    // Valuation price stays the winning saved Price ($6), while unit price averages to $4/ea.
    expect(fieldValueOf(quotedProductDetail.fields.price)).toBe(6);
    expect(fieldValueOf(quotedProductDetail.fields.unitPriceDetailLabel)).toBe(
      "$4/ea · average of 2",
    );

    const publicIngs = await publicFieldEnvelopeRows({
      db: ctx.db,
      entity: "ingredient",
      schema: ingredientWithFoodLeanOut,
      rows: await getIngredientsByIDs(ctx.db, context.usdaClient, [
        quotedIngEntityId,
      ]),
    });
    const ingProducts = (publicIngs[0]?.product ?? []).map((p) => ({
      id: p.id,
      unitMappings: p.unitMappings,
      food: fieldValueOf(p.fields.food) ?? null,
      labelNutrition: p.labelNutrition,
      price: fieldValueOf(p.fields.price) ?? null,
      measuredPrices: measuredPricesOf(p.fields),
      averagePrices: averagePricesOf(p.fields),
    }));
    expect(ingredientUnitPrices(ingProducts).natural).toEqual({
      unit: "each",
      price: 4,
    });
  });

  it("collapses equivalent unit spellings via engine parsing while preserving original amount units", async () => {
    const seller = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Bulk Pantry",
    });
    const product = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic cup-priced grain" }),
      ctx.actor,
    );

    await recordPrice(
      ctx.db,
      {
        productId: product.id,
        vendorId: seller.output.id,
        price: 2,
        amount: { value: 1, unit: "cup" },
        seenOn: "2026-04-10",
        estimated: false,
        sourceUrl: null,
        note: null,
      },
      ctx.actor,
    );
    await recordPrice(
      ctx.db,
      {
        productId: product.id,
        vendorId: seller.output.id,
        price: 2,
        amount: { value: 1, unit: "cups" },
        seenOn: "2026-04-10",
        estimated: false,
        sourceUrl: null,
        note: null,
      },
      ctx.actor,
    );
    await recordPrice(
      ctx.db,
      {
        productId: product.id,
        vendorId: seller.output.id,
        price: 6,
        amount: { value: 1, unit: "cup" },
        seenOn: "2026-04-12",
        estimated: false,
        sourceUrl: null,
        note: null,
      },
      ctx.actor,
    );

    const observations =
      (await loadProductPriceObservations(ctx.db, [product.entityId])).get(
        product.entityId,
      ) ?? [];
    expect(observations).toHaveLength(2);
    expect(observations.every((obs) => obs.normalizedUnit === "cup")).toBe(
      true,
    );

    const groups = (await loadAveragePrices(ctx.db, [product.entityId])).get(
      product.entityId,
    );
    expect(groups).toEqual([
      { unit: "cup", price: 4, count: 2, estimated: false },
    ]);

    // Original spelling (`cups`) stays in `amount.unit` while `normalizedUnit` is canonical (`cup`).
    const pluralOnly = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic plural-unit grain" }),
      ctx.actor,
    );
    await recordPrice(
      ctx.db,
      {
        productId: pluralOnly.id,
        vendorId: seller.output.id,
        price: 4,
        amount: { value: 2, unit: "cups" },
        seenOn: "2026-04-10",
        estimated: false,
        sourceUrl: null,
        note: null,
      },
      ctx.actor,
    );
    const pluralObs =
      (await loadProductPriceObservations(ctx.db, [pluralOnly.entityId])).get(
        pluralOnly.entityId,
      ) ?? [];
    expect(pluralObs).toHaveLength(1);
    expect(pluralObs[0]?.amount).toEqual({ value: 2, unit: "cups" });
    expect(pluralObs[0]?.normalizedUnit).toBe("cup");
  });

  it("projects nested kits and consolidates converging kit paths into one observation per Expense", async () => {
    // (1) Nested kit: outerKit -> innerKit -> nestedPart (1/2 * 1/2 = 1/4 share).
    const nestedPart = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic nested tip" }),
      ctx.actor,
    );
    const innerPeer = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic inner peer" }),
      ctx.actor,
    );
    const outerPeer = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic outer peer" }),
      ctx.actor,
    );
    const innerKit = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic inner kit" }),
      ctx.actor,
    );
    const outerKit = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic outer kit" }),
      ctx.actor,
    );
    await attachProductComponents(
      ctx.db,
      innerKit.entityId,
      [
        { productId: nestedPart.entityId, quantity: 1 },
        { productId: innerPeer.entityId, quantity: 1 },
      ],
      ctx.actor,
    );
    await attachProductComponents(
      ctx.db,
      outerKit.entityId,
      [
        { productId: innerKit.entityId, quantity: 1 },
        { productId: outerPeer.entityId, quantity: 1 },
      ],
      ctx.actor,
    );

    const outerExp = await createRepoEntity(
      ctx,
      "expense",
      makeExpenseInput({
        name: "Synthetic outer kit order",
        date: "2026-04-01",
        cost: 40, // 1/2 to innerKit ($20) -> 1/2 to nestedPart ($10 for 1 unit)
        productId: outerKit.id,
        productQuantity: 1,
      }),
    );
    await createRepoEntity(
      ctx,
      "expense",
      makeExpenseInput({
        name: "Synthetic direct tip",
        date: "2026-04-05",
        cost: 6,
        productId: nestedPart.id,
        productQuantity: 1,
      }),
    );

    const nestedObs =
      (await loadProductPriceObservations(ctx.db, [nestedPart.entityId])).get(
        nestedPart.entityId,
      ) ?? [];
    expect(nestedObs).toHaveLength(2);
    const nestedKitObs = nestedObs.find((obs) => obs.source === "kit");
    expect(nestedKitObs).toMatchObject({
      basis: "paid",
      source: "kit",
      id: outerExp.output.id,
      price: 10,
      amount: { value: 1, unit: "each" },
      normalizedUnit: "each",
      normalizedQuantity: 1,
      rate: 10,
    });
    expect(
      (await loadAveragePrices(ctx.db, [nestedPart.entityId])).get(
        nestedPart.entityId,
      ),
    ).toEqual([{ unit: "each", price: 8, count: 2, estimated: false }]);

    // (2) Converging diamond kit paths: diamondOuter -> subA (1x part) + subB (2x part).
    //     One $24 Expense on diamondOuter reaches diamondPart via subA ($6, qty 1) and
    //     subB ($6, qty 2) and must consolidate into ONE observation ($12 for 3 units = $4/ea).
    const diamondPart = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic diamond bit" }),
      ctx.actor,
    );
    const peerA = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic diamond peer A" }),
      ctx.actor,
    );
    const peerB = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic diamond peer B" }),
      ctx.actor,
    );
    const subA = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic diamond sub A" }),
      ctx.actor,
    );
    const subB = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic diamond sub B" }),
      ctx.actor,
    );
    const diamondOuter = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic diamond bundle" }),
      ctx.actor,
    );
    await attachProductComponents(
      ctx.db,
      subA.entityId,
      [
        { productId: diamondPart.entityId, quantity: 1 },
        { productId: peerA.entityId, quantity: 1 },
      ],
      ctx.actor,
    );
    await attachProductComponents(
      ctx.db,
      subB.entityId,
      [
        { productId: diamondPart.entityId, quantity: 2 },
        { productId: peerB.entityId, quantity: 2 },
      ],
      ctx.actor,
    );
    await attachProductComponents(
      ctx.db,
      diamondOuter.entityId,
      [
        { productId: subA.entityId, quantity: 1 },
        { productId: subB.entityId, quantity: 1 },
      ],
      ctx.actor,
    );

    const diamondExp = await createRepoEntity(
      ctx,
      "expense",
      makeExpenseInput({
        name: "Synthetic diamond bundle order",
        date: "2026-04-02",
        cost: 24,
        productId: diamondOuter.id,
        productQuantity: 1,
      }),
    );
    await createRepoEntity(
      ctx,
      "expense",
      makeExpenseInput({
        name: "Synthetic direct diamond bit",
        date: "2026-04-06",
        cost: 8,
        productId: diamondPart.id,
        productQuantity: 1,
      }),
    );

    const diamondObs =
      (await loadProductPriceObservations(ctx.db, [diamondPart.entityId])).get(
        diamondPart.entityId,
      ) ?? [];
    expect(diamondObs).toHaveLength(2);
    const consolidatedKit = diamondObs.find((obs) => obs.source === "kit");
    expect(consolidatedKit).toMatchObject({
      basis: "paid",
      source: "kit",
      id: diamondExp.output.id,
      price: 12,
      amount: { value: 3, unit: "each" },
      normalizedUnit: "each",
      normalizedQuantity: 3,
      rate: 4,
    });
    expect(
      (await loadAveragePrices(ctx.db, [diamondPart.entityId])).get(
        diamondPart.entityId,
      ),
    ).toEqual([{ unit: "each", price: 6, count: 2, estimated: false }]);
  });
});
