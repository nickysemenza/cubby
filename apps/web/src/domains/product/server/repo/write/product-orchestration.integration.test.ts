import { createRepoEntity } from "tooling/factories/repo";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { quickCreateProduct } from "~/domains/product/server/repo/crud";
import { createProductWriteActions } from "~/domains/product/server/repo/write/product-writes";
import type { UpcLookupPort } from "~/domains/product/server/service/upc-lookup";
import type { UPCLookupResponse } from "~/domains/product/upc.contract";
import { RecipeCostingService } from "~/domains/recipe/server/repo/recipe-costing";
import type { UsdaFoodBatchPort } from "~/domains/usda-food/server/repo/usda-helpers";
import type { UsdaFoodLookupPort } from "~/server/clients/usda";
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

  it("resolves concurrent ISBN creation to one Product", async () => {
    const canonical = "09780132350884";
    const services = [
      unexpectedUsdaClient(),
      upcLookupClient(async () =>
        upcResponse({ brand: "Synthetic Book Press" }),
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

  it("uses the UPC price only when the Product has no purchase history", async () => {
    const upc = "076666666669";
    const product = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Unpriced widget", barcode: upc }),
      ctx.actor,
    );
    const result = await applyUpcDataWithSideEffects(
      {
        db: ctx.db,
        product: createProductWriteActions(ctx.db, usdaClient()),
        recipeCosting: new RecipeCostingService(ctx.db, usdaClient()),
        upcLookupClient: upcLookupClient(async () =>
          upcResponse({ upc, priceDollars: 9.99 }),
        ),
      },
      { id: product.entityId, upc },
      ctx.actor,
    );

    expect(result.pricing).toMatchObject({
      derivedPrice: null,
      effectivePrice: 9.99,
      source: "explicit",
    });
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
