import { fieldResolutionSchema } from "@cubby/schemas/field-resolution";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { createRepoEntity } from "tooling/factories/repo";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";
import { z } from "zod";

import { recordPrice } from "~/domains/price/server/repo/price";
import { entityKernelContextSchema } from "~/server/entity-kernel/adapter";
import { entityCommandSchema } from "~/server/entity-kernel/contracts";
import { entityBrowserMutationCommandSchema } from "~/server/entity-kernel/contracts";
import { executeEntity } from "~/server/entity-kernel/execute";
import { loadEntityProvenanceGraph } from "~/server/generic/field-explanation/operations/entity-provenance-graph";
import { explainField } from "~/server/generic/field-explanation/operations/field-explanation.server";
import { bindShortcodeResolver } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { drainStoredDerived } from "~/server/testing/background-queue";
import { drainFixtureDerivedWrites } from "~/server/testing/derived-refresh";
import {
  createProductIdentityFixture,
  listProductsFixture,
  makeExpenseInput,
  makeProductInput,
} from "~/server/testing/repo.fixtures";
import { createTestRequestContext } from "~/server/testing/request-context";

import { readProduct } from "./crud";
import { productScaffold } from "./list-scaffold";
import { loadProductPaidPrices } from "./pricing";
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
      source: "expense-derived unit price",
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
      source: "expense-derived unit price",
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
});
