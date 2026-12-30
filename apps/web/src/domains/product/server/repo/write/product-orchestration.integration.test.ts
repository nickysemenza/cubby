import { eq } from "drizzle-orm";
import { createRepoEntity } from "tooling/factories/repo";
import { taxonomyShortcode } from "tooling/test/product-category-fixtures";
import { withTestDb } from "tooling/test/test-setup";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { recordPrice } from "~/domains/price/server/repo/price";
import { quickCreateProduct } from "~/domains/product/server/repo/crud";
import { createProductWriteActions } from "~/domains/product/server/repo/write/product-writes";
import type { UpcLookupPort } from "~/domains/product/server/service/upc-lookup";
import type { UPCLookupResponse } from "~/domains/product/upc.contract";
import { RecipeCostingService } from "~/domains/recipe/server/repo/recipe-costing";
import type { UsdaFoodBatchPort } from "~/domains/usda-food/server/repo/usda-helpers";
import type { UsdaFoodLookupPort } from "~/server/clients/usda";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { price, product as productTable } from "~/server/db/schema";
import { runDiagnostic } from "~/server/generic/problems/service/problem-diagnostics.service";
import { drainStoredDerived } from "~/server/testing/background-queue";
import {
  createProductIdentityFixture,
  makeExpenseInput,
  makeProductInput,
} from "~/server/testing/repo.fixtures";

import {
  applyUpcDataWithSideEffects,
  findOrCreateByCode,
  findOrCreateByUPC,
} from "./product-orchestration";

// These deterministic adapters sit at genuine external seams. They contain no
// spies: tests assert only on orchestration outcomes, and an adapter that must
// not be reached throws if the production branch selection is wrong.
const usdaClient = (
  findFood: UsdaFoodLookupPort["findFood"] = async () => null,
): UsdaFoodLookupPort & UsdaFoodBatchPort => ({
  findFood,
  findFoodsBatch: async (lookups) => Promise.all(lookups.map(findFood)),
});

const upcLookupClient = (
  lookup: (upc: string) => Promise<UPCLookupResponse | null> = async () => null,
): UpcLookupPort => ({
  lookup,
  lookupBatch: async (upcs: string[]) => {
    const entries = await Promise.all(
      upcs.map(async (upc) => [upc, await lookup(upc)] as const),
    );
    return new Map(
      entries.filter(
        (entry): entry is readonly [string, UPCLookupResponse] =>
          entry[1] != null,
      ),
    );
  },
});

const unexpectedUsdaClient = () =>
  usdaClient(async () => {
    throw new Error("USDA lookup was not expected");
  });

const unexpectedUpcLookupClient = () =>
  upcLookupClient(async () => {
    throw new Error("UPC lookup was not expected");
  });

const upcResponse = (
  overrides: Partial<UPCLookupResponse> = {},
): UPCLookupResponse => ({
  upc: "000000000000",
  name: "Widget Deluxe",
  manufacturer: "Widget Co",
  brand: null,
  category: null,
  description: null,
  priceDollars: null,
  imageUrl: null,
  source: "upcitemdb",
  cached: false,
  ...overrides,
});

describe("findOrCreateByUPC", () => {
  const ctx = withTestDb();

  afterEach(() => {
    vi.useRealTimers();
  });

  it("saves an estimated Price rounded to cents on the household local date and leaves Product.price null", async () => {
    // 2026-07-23 02:30 UTC is 2026-07-22 in America/Los_Angeles.
    vi.useFakeTimers({
      now: new Date("2026-07-23T02:30:00.000Z"),
      toFake: ["Date"],
    });
    const upc = "061111111115";
    const created = await findOrCreateByUPC(
      ctx.db,
      usdaClient(),
      upcLookupClient(async () =>
        upcResponse({
          upc,
          name: "Synthetic Half-Cent Widget",
          priceDollars: 9.125,
        }),
      ),
      upc,
      undefined,
      ctx.actor,
    );
    expect(created.created).toBe(true);

    // Retry finds the existing product and does not duplicate the Price.
    const retried = await findOrCreateByUPC(
      ctx.db,
      usdaClient(),
      upcLookupClient(async () =>
        upcResponse({
          upc,
          name: "Synthetic Half-Cent Widget",
          priceDollars: 9.125,
        }),
      ),
      upc,
      undefined,
      ctx.actor,
    );
    expect(retried.created).toBe(false);
    expect(retried.product.id).toBe(created.product.id);

    const [row] = await repositoryQueries(ctx.db)
      .select({ id: productTable.id, price: productTable.price })
      .from(productTable)
      .where(eq(productTable.shortcode, created.product.id));
    expect(row?.price).toBeNull();

    const savedPrices = await repositoryQueries(ctx.db)
      .select()
      .from(price)
      .where(eq(price.productId, row!.id));
    expect(savedPrices).toHaveLength(1);
    expect(savedPrices[0]).toMatchObject({
      vendorId: null,
      seenOn: "2026-07-22",
      price: 913n,
      amountValue: 1,
      amountUnit: "each",
      estimated: true,
      sourceUrl: null,
      note: "Typical price from the barcode lookup.",
    });
  });

  it("ignores missing, zero, negative, non-finite, and sub-cent UPC lookup prices", async () => {
    const cases = [
      { upc: "062222222219", priceDollars: null },
      { upc: "062222222226", priceDollars: 0 },
      { upc: "062222222233", priceDollars: -5 },
      { upc: "062222222240", priceDollars: Number.NaN },
      { upc: "062222222257", priceDollars: Number.POSITIVE_INFINITY },
      { upc: "062222222264", priceDollars: 0.004 },
    ];
    for (const { upc, priceDollars } of cases) {
      const created = await findOrCreateByUPC(
        ctx.db,
        usdaClient(),
        upcLookupClient(async () =>
          upcResponse({ upc, name: `Synthetic ${upc}`, priceDollars }),
        ),
        upc,
        undefined,
        ctx.actor,
      );
      const [row] = await repositoryQueries(ctx.db)
        .select({ id: productTable.id, price: productTable.price })
        .from(productTable)
        .where(eq(productTable.shortcode, created.product.id));
      expect(row?.price).toBeNull();
      const savedPrices = await repositoryQueries(ctx.db)
        .select({ id: price.id })
        .from(price)
        .where(eq(price.productId, row!.id));
      expect(savedPrices).toEqual([]);
    }
  });

  it("resolves a concurrent create race to one winner without throwing", async () => {
    const upc = "066666666660";
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    // Distinct names force the loser through identifier conflict handling,
    // rather than accidentally recovering on Product's name index.
    const contender = findOrCreateByUPC(
      ctx.db,
      usdaClient(async () => {
        entered.resolve();
        await release.promise;
        return null;
      }),
      upcLookupClient(),
      upc,
      "Synthetic waiting product",
      ctx.actor,
    );
    await entered.promise;
    try {
      const winner = await findOrCreateByUPC(
        ctx.db,
        usdaClient(),
        upcLookupClient(),
        upc,
        "Synthetic winning product",
        ctx.actor,
      );
      release.resolve();
      const recovered = await contender;
      expect(winner.created).toBe(true);
      expect(recovered.created).toBe(false);
      expect(recovered.product.id).toBe(winner.product.id);
    } finally {
      release.resolve();
      await contender.catch(() => undefined);
    }
  });
});

describe("findOrCreateByCode", () => {
  const ctx = withTestDb();

  it("resolves concurrent ISBN creation to one Product and one estimated Price", async () => {
    const canonical = "09780132350884";
    const services = [
      unexpectedUsdaClient(),
      upcLookupClient(async () =>
        upcResponse({
          brand: "Synthetic Book Press",
          priceDollars: 24.5,
        }),
      ),
    ] as const;
    const [a, b] = await Promise.all([
      findOrCreateByCode(
        ctx.db,
        services[0],
        services[1],
        { kind: "isbn", value: canonical },
        ctx.actor,
      ),
      findOrCreateByCode(
        ctx.db,
        services[0],
        services[1],
        { kind: "isbn", value: canonical },
        ctx.actor,
      ),
    ]);

    expect(
      [a.created, b.created].sort(
        (left, right) => Number(left) - Number(right),
      ),
    ).toEqual([false, true]);
    expect(a.product.id).toBe(b.product.id);
    expect(a.product.brandId).not.toBeNull();
    expect(a.product.brandName).toBe("Synthetic Book Press");

    const [row] = await repositoryQueries(ctx.db)
      .select({ id: productTable.id, price: productTable.price })
      .from(productTable)
      .where(eq(productTable.shortcode, a.product.id));
    expect(row?.price).toBeNull();
    const savedPrices = await repositoryQueries(ctx.db)
      .select()
      .from(price)
      .where(eq(price.productId, row!.id));
    expect(savedPrices).toHaveLength(1);
    expect(savedPrices[0]).toMatchObject({
      vendorId: null,
      price: 2450n,
      amountValue: 1,
      amountUnit: "each",
      estimated: true,
      sourceUrl: null,
      note: "Typical price from the barcode lookup.",
    });
  });

  it("classifies a raw scan: a printed product label resolves by lookup", async () => {
    const upc = "044444444440";
    const existing = await quickCreateProduct(
      ctx.db,
      { name: "Labelled Widget", barcode: upc },
      ctx.actor,
    );
    const result = await findOrCreateByCode(
      ctx.db,
      unexpectedUsdaClient(),
      unexpectedUpcLookupClient(),
      { kind: "scan", value: `https://cubby.example.com/${existing.id}` },
      ctx.actor,
    );
    // A label resolves through the detail read, so compare identity, not shape.
    expect(result.created).toBe(false);
    expect(result.product.id).toBe(existing.id);
  });

  it("classifies a raw scan: a barcode takes the UPC path", async () => {
    const upc = "055555555550";
    const existing = await quickCreateProduct(
      ctx.db,
      { name: "Scanned Widget", barcode: upc },
      ctx.actor,
    );
    const result = await findOrCreateByCode(
      ctx.db,
      unexpectedUsdaClient(),
      unexpectedUpcLookupClient(),
      { kind: "scan", value: ` ${upc} ` },
      ctx.actor,
    );
    expect(result).toEqual({
      product: existing,
      created: false,
      sideEffects: {},
    });
  });

  it("refuses a raw scan that names nothing stockable with the scanner's copy", async () => {
    await expect(
      findOrCreateByCode(
        ctx.db,
        unexpectedUsdaClient(),
        unexpectedUpcLookupClient(),
        { kind: "scan", value: "RCP-4K7M" },
        ctx.actor,
      ),
    ).rejects.toMatchObject({
      message: "That's a recipe label — nothing that sits on a shelf.",
      reason: "SCAN_CODE_UNRECOGNIZED",
    });
  });
});

describe("applyUpcDataWithSideEffects", () => {
  const ctx = withTestDb();

  it("saves an estimated Price when the Product has no effective price, and never duplicates on retry", async () => {
    const upc = "076666666669";
    const product = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Unpriced widget", barcode: upc }),
      ctx.actor,
    );
    const productActions = createProductWriteActions(ctx.db, usdaClient());
    const services = {
      db: ctx.db,
      product: productActions,
      recipeCosting: new RecipeCostingService(ctx.db, usdaClient()),
      upcLookupClient: upcLookupClient(async () =>
        upcResponse({ upc, priceDollars: 9.99 }),
      ),
    };
    const result = await applyUpcDataWithSideEffects(
      services,
      { id: product.entityId, upc },
      ctx.actor,
    );

    expect(result.price).toBeNull();
    const savedPrices = await repositoryQueries(ctx.db)
      .select()
      .from(price)
      .where(eq(price.productId, product.entityId));
    expect(savedPrices).toHaveLength(1);
    expect(savedPrices[0]).toMatchObject({
      vendorId: null,
      price: 999n,
      amountValue: 1,
      amountUnit: "each",
      estimated: true,
      sourceUrl: null,
      note: "Typical price from the barcode lookup.",
    });

    await drainStoredDerived(ctx.db);
    const published = await productActions.getProductByID(product.entityId);
    expect(published.price).toBeNull();
    expect(published.pricing).toMatchObject({
      derivedPrice: null,
      effectivePrice: 9.99,
      source: "recorded",
      recordedPrice: {
        price: 9.99,
        estimated: true,
        seller: null,
      },
    });

    // A retry sees the saved Price and does not insert a duplicate.
    await applyUpcDataWithSideEffects(
      services,
      { id: product.entityId, upc },
      ctx.actor,
    );
    const afterRetry = await repositoryQueries(ctx.db)
      .select({ id: price.id })
      .from(price)
      .where(eq(price.productId, product.entityId));
    expect(afterRetry).toHaveLength(1);
  });

  it("skips saving a UPC Price when the Product already has a saved $0 Price, a manual price, or a service category", async () => {
    const productActions = createProductWriteActions(ctx.db, usdaClient());
    const apply = (id: typeof freeProduct.entityId, upc: string) =>
      applyUpcDataWithSideEffects(
        {
          db: ctx.db,
          product: productActions,
          recipeCosting: new RecipeCostingService(ctx.db, usdaClient()),
          upcLookupClient: upcLookupClient(async () =>
            upcResponse({ upc, priceDollars: 14.99 }),
          ),
        },
        { id, upc },
        ctx.actor,
      );

    // Existing $0 (free) saved Price counts as an effective price.
    const freeUpc = "078888888812";
    const freeProduct = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Free widget", barcode: freeUpc }),
      ctx.actor,
    );
    await recordPrice(
      ctx.db,
      {
        productId: freeProduct.id,
        vendorId: null,
        seenOn: "2026-06-01",
        price: 0,
        amount: { value: 1, unit: "each" },
        estimated: false,
        sourceUrl: null,
        note: "Free sample",
      },
      ctx.actor,
    );
    await apply(freeProduct.entityId, freeUpc);
    expect(
      await repositoryQueries(ctx.db)
        .select({ price: price.price })
        .from(price)
        .where(eq(price.productId, freeProduct.entityId)),
    ).toEqual([{ price: 0n }]);

    // Existing manual Product.price is not shadowed by a UPC Price.
    const manualUpc = "078888888829";
    const manualProduct = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Manual widget", barcode: manualUpc, price: 7 }),
      ctx.actor,
    );
    await apply(manualProduct.entityId, manualUpc);
    expect(
      await repositoryQueries(ctx.db)
        .select({ id: price.id })
        .from(price)
        .where(eq(price.productId, manualProduct.entityId)),
    ).toEqual([]);

    // Service products have no valuation price and never receive UPC Prices,
    // even when retried.
    const serviceUpc = "078888888836";
    const serviceCategory = await createRepoEntity(ctx, "productCategory", {
      name: "Synthetic UPC Service",
      feature: null,
      parentId: taxonomyShortcode("services"),
    });
    const serviceProduct = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({
        name: "Synthetic Service Plan",
        barcode: serviceUpc,
        categoryId: serviceCategory.output.id,
      }),
      ctx.actor,
    );
    await apply(serviceProduct.entityId, serviceUpc);
    await apply(serviceProduct.entityId, serviceUpc);
    expect(
      await repositoryQueries(ctx.db)
        .select({ id: price.id })
        .from(price)
        .where(eq(price.productId, serviceProduct.entityId)),
    ).toEqual([]);
  });

  it("keeps an Expense-derived price and omits the corresponding UPC proposal", async () => {
    const upc = "077777777770";
    const product = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Ledger-priced widget", barcode: upc }),
      ctx.actor,
    );
    await createRepoEntity(
      ctx,
      "expense",
      makeExpenseInput({
        name: "Ledger-priced widget purchase",
        cost: 12,
        productId: product.id,
        productQuantity: 2,
      }),
    );
    const lookup = upcLookupClient(async () =>
      upcResponse({ upc, priceDollars: 9.99 }),
    );
    const productActions = createProductWriteActions(ctx.db, usdaClient());
    const result = await applyUpcDataWithSideEffects(
      {
        db: ctx.db,
        product: productActions,
        recipeCosting: new RecipeCostingService(ctx.db, usdaClient()),
        upcLookupClient: lookup,
      },
      { id: product.entityId, upc },
      ctx.actor,
    );

    expect(result.price).toBeNull();
    expect(
      await repositoryQueries(ctx.db)
        .select({ id: price.id })
        .from(price)
        .where(eq(price.productId, product.entityId)),
    ).toEqual([]);
    await drainStoredDerived(ctx.db);
    const published = await productActions.getProductByID(product.entityId);
    expect(published.pricing).toMatchObject({
      derivedPrice: 6,
      effectivePrice: 6,
      source: "derived",
    });

    const diagnostic = await runDiagnostic(
      ctx.db,
      "products-with-better-upc-data",
      { upcLookupClient: unexpectedUpcLookupClient() },
      { kind: "sample", limit: 12 },
    );
    expect(diagnostic.items).toEqual([]);
    expect(diagnostic.count).toBe(0);
  });
});
