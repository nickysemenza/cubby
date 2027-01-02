import type { UsdaFoodListRow } from "@cubby/schemas/usda";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it, vi } from "vite-plus/test";

import { listEntities } from "~/entity/model/list-contracts";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { listOperations } from "~/server/entity-kernel/list-operations";
import { buildKernelContext } from "~/server/entity-kernel/reference-universe.fixtures";
import { refreshSearchDocument } from "~/server/generic/search/repo/search-document";
import { publishQualityFixtures } from "~/server/testing/quality.fixtures";

import {
  browseWorkRecords,
  readWorkRecordCounts,
  type WorkRecordsContext,
} from "./work-records";

function syntheticUsdaFood(
  fdcId: number,
  description: string,
  linkedProducts: UsdaFoodListRow["linkedProducts"] = [],
): UsdaFoodListRow {
  return {
    fdc_id: fdcId,
    description,
    brandedFoodInfo: null,
    legacyFoodInfo: null,
    foodInfo: {
      data_type: "foundation_food",
      description,
    },
    nutritionInfo: { nutrientsPer100: {} },
    portionInfoRaw: [],
    inferredUnitMappings: [],
    linkedProducts,
  };
}

function makeUsdaService(
  foods: readonly UsdaFoodListRow[],
  options?: { fail?: boolean },
): WorkRecordsContext["usdaService"] {
  const listFoods = vi.fn(
    async (
      nameFilter?: string,
      _dataType?: unknown,
      _sort?: unknown,
      pagination?: { pageIndex: number; pageSize: number },
      _foodsOnly?: boolean,
      _dataTypes?: unknown,
      linkedProductsOnly?: boolean,
    ) => {
      if (options?.fail) {
        throw new Error("Synthetic USDA worker timeout");
      }
      const lower = nameFilter?.trim().toLowerCase();
      const filtered = foods.filter((food) => {
        if (linkedProductsOnly && food.linkedProducts.length === 0)
          return false;
        if (lower && !food.foodInfo.description.toLowerCase().includes(lower))
          return false;
        return true;
      });
      const pageIndex = pagination?.pageIndex ?? 0;
      const pageSize = pagination?.pageSize ?? 50;
      const start = pageIndex * pageSize;
      return {
        data: filtered.slice(start, start + pageSize),
        count: filtered.length,
      };
    },
  );
  const countLinkedFoods = vi.fn(async (nameFilter?: string) => {
    if (options?.fail) {
      throw new Error("Synthetic USDA worker timeout");
    }
    const lower = nameFilter?.trim().toLowerCase();
    return foods.filter((food) => {
      if (food.linkedProducts.length === 0) return false;
      if (lower && !food.foodInfo.description.toLowerCase().includes(lower))
        return false;
      return true;
    }).length;
  });
  return {
    findFood: vi.fn(async () => null),
    getFoodSummaryByID: vi.fn(async () => null),
    countLinkedFoods,
    listFoods,
  };
}

describe("workRecords service", () => {
  const ctx = withTestDb();

  it("matches every owning generic list count across all 38 local types plus linked USDA foods", async () => {
    const member = await insertFieldsFixture(ctx.db, "ledgerParty", {
      kind: "member",
      name: "Synthetic household member",
      userId: ctx.actor.userId,
    });
    const vendor = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic corner market",
    });
    const product = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic rolled oats",
      brandId: vendor.id,
    });
    await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: vendor.id,
      displayLabel: "Synthetic weekly order",
      date: "2026-12-10",
    });
    await insertFieldsFixture(ctx.db, "run", {
      actorUserId: ctx.actor.userId,
      actorName: "Synthetic member",
      actorEmail: "",
      ledgerPartyId: member.id,
      actorLedgerPartyShortcode: member.shortcode,
      purpose: "maintenance",
      trigger: "scheduled",
      routine: true,
    });
    await insertFieldsFixture(ctx.db, "place", {
      name: "Synthetic neighborhood bakery",
    });
    await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic deleted vendor",
      deletedAt: new Date("2026-01-01T00:00:00Z"),
    });

    const linkedFood = syntheticUsdaFood(900101, "Synthetic oats, dry", [
      { id: product.shortcode, name: "Synthetic rolled oats" } as never,
    ]);
    const unlinkedCatalogFood = syntheticUsdaFood(
      900102,
      "Synthetic catalog-only quinoa",
      [],
    );
    const usdaService = makeUsdaService([linkedFood, unlinkedCatalogFood]);
    const kernelContext: WorkRecordsContext = {
      ...buildKernelContext(ctx.db),
      usdaService,
    };

    const summary = await readWorkRecordCounts(kernelContext);
    expect(summary.usdaLinked).toEqual({
      available: true,
      count: 1,
      error: null,
    });

    // Verify all 38 list entities against an independent read of each owning
    // generic list (empty filters, includeCount: true).
    let independentLocalTotal = 0;
    for (const entity of listEntities) {
      const operations = await listOperations(entity);
      const independent = await operations.listFields(
        kernelContext,
        {
          filters: {},
          pagination: { pageIndex: 0, pageSize: 1 },
          includeCount: true,
          includeTotals: false,
          includeSummaries: false,
          includeActions: false,
        },
        ["id"],
      );
      expect(summary.counts[entity], `count mismatch for ${entity}`).toBe(
        independent.meta.totalCount,
      );
      independentLocalTotal += independent.meta.totalCount ?? 0;
    }
    expect(summary.totalKnown).toBe(independentLocalTotal + 1);
  });

  it("distinguishes an unavailable USDA source from zero linked foods", async () => {
    const usdaService = makeUsdaService([], { fail: true });
    const kernelContext: WorkRecordsContext = {
      ...buildKernelContext(ctx.db),
      usdaService,
    };
    const before = await readWorkRecordCounts(kernelContext);
    await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic hardware shop",
    });

    const summary = await readWorkRecordCounts(kernelContext);
    expect(summary.usdaLinked.available).toBe(false);
    expect(summary.usdaLinked.count).toBeNull();
    expect(summary.usdaLinked.error).toContain("Synthetic USDA worker timeout");
    expect(summary.counts.vendor).toBe(before.counts.vendor + 1);

    const page = await browseWorkRecords(kernelContext, {
      pageIndex: 0,
      pageSize: 20,
    });
    expect(page.items.some((item) => item.entity === "vendor")).toBe(true);
    expect(page.partialWarnings.length).toBeGreaterThan(0);
  });

  it("paginates cross-type All records with permitted scores and linked USDA foods only", async () => {
    const vendor = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic kettle maker",
    });
    const product = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic gooseneck kettle",
      brandId: vendor.id,
    });
    const purchase = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: vendor.id,
      displayLabel: "Synthetic kettle order",
      date: "2026-12-15",
    });
    await publishQualityFixtures(ctx.db, "purchase");
    await publishQualityFixtures(ctx.db, "product");
    const linkedFood = syntheticUsdaFood(
      900201,
      "Synthetic black tea, brewed",
      [{ id: product.shortcode, name: "Synthetic gooseneck kettle" } as never],
    );
    const catalogOnlyFood = syntheticUsdaFood(
      900202,
      "Synthetic unlinked catalog food",
      [],
    );
    const usdaService = makeUsdaService([linkedFood, catalogOnlyFood]);
    const kernelContext: WorkRecordsContext = {
      ...buildKernelContext(ctx.db),
      usdaService,
    };

    const collected: string[] = [];
    const itemsByKey = new Map<
      string,
      Awaited<ReturnType<typeof browseWorkRecords>>["items"][number]
    >();
    let pageIndex = 0;
    let totalCount = 0;
    for (;;) {
      const page = await browseWorkRecords(kernelContext, {
        pageIndex,
        pageSize: 5,
      });
      if (pageIndex === 0) totalCount = page.totalCount;
      for (const item of page.items) {
        const key = `${item.entity}:${item.id}`;
        collected.push(key);
        itemsByKey.set(key, item);
      }
      if (!page.hasNextPage) break;
      pageIndex += 1;
      expect(pageIndex).toBeLessThan(50);
    }

    // Purchase and Product scores are shown directly (never hidden by canShowResearchScore).
    const purchaseItem = itemsByKey.get(`purchase:${purchase.shortcode}`);
    expect(purchaseItem?.dataQuality).not.toBeNull();
    expect(typeof purchaseItem?.dataQuality?.score).toBe("number");

    const productItem = itemsByKey.get(`product:${product.shortcode}`);
    expect(productItem?.dataQuality).not.toBeNull();
    expect(typeof productItem?.dataQuality?.score).toBe("number");

    expect(collected).toContain(`purchase:${purchase.shortcode}`);
    expect(collected).toContain(`vendor:${vendor.shortcode}`);
    expect(collected).toContain(`product:${product.shortcode}`);
    expect(collected).toContain("usda-food:900201");
    expect(collected).not.toContain("usda-food:900202");
    expect(new Set(collected).size).toBe(totalCount);
  });

  it("searches across shortcodes, indexed entities, fallback entities, and linked USDA foods", async () => {
    const vendor = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic solstice roasters",
    });
    const product = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic solstice beans",
      brandId: vendor.id,
    });
    const place = await insertFieldsFixture(ctx.db, "place", {
      name: "Synthetic solstice cafe",
    });
    await refreshSearchDocument(ctx.db, "product", product.id);
    await refreshSearchDocument(ctx.db, "vendor", vendor.id);

    const linkedFood = syntheticUsdaFood(900301, "Synthetic solstice cocoa", [
      { id: product.shortcode, name: "Synthetic solstice beans" } as never,
    ]);
    const unlinkedFood = syntheticUsdaFood(
      900302,
      "Synthetic solstice unlinked",
      [],
    );
    const usdaService = makeUsdaService([linkedFood, unlinkedFood]);
    const kernelContext: WorkRecordsContext = {
      ...buildKernelContext(ctx.db),
      usdaService,
    };

    const byCode = await browseWorkRecords(kernelContext, {
      query: product.shortcode,
      pageIndex: 0,
      pageSize: 10,
    });
    expect(byCode.items.map((item) => item.id)).toEqual([product.shortcode]);

    const byText = await browseWorkRecords(kernelContext, {
      query: "solstice",
      pageIndex: 0,
      pageSize: 20,
    });
    const keys = byText.items.map((item) => `${item.entity}:${item.id}`);
    expect(keys).toContain(`product:${product.shortcode}`);
    expect(keys).toContain(`vendor:${vendor.shortcode}`);
    expect(keys).toContain(`place:${place.shortcode}`);
    expect(keys).toContain("usda-food:900301");
    expect(keys).not.toContain("usda-food:900302");

    // Fallback single-type search on an entity without a native text filter (`place`).
    const placeOnly = await browseWorkRecords(kernelContext, {
      type: "place",
      query: "solstice",
      pageIndex: 0,
      pageSize: 10,
    });
    expect(placeOnly.items.map((item) => item.id)).toEqual([place.shortcode]);
  });
});
