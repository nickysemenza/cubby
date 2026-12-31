import {
  productGroupOut,
  productGroupsOut,
} from "@cubby/schemas/product-group";
import { moneyToMinor } from "@cubby/schemas/values/money";
import { eq, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";
import { z } from "zod";

import { setColor } from "~/domains/color/server/repo/color";
import {
  readProductGroup,
  readProductGroups,
  readProductVersions,
} from "~/domains/product/server/repo/product-group-read";
import { appendDecisions } from "~/server/ai/fields/repo/append-decisions";
import { recordScopeKey } from "~/server/ai/fields/repo/provenance-keys";
import { withDatabaseOperationMetrics } from "~/server/db/db-observability";
import { getDb } from "~/server/db/helpers/core";
import { namesMakerSql, notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import {
  catalogTable,
  price,
  product,
  productCatalogEntry,
  productCategory,
  vendor,
} from "~/server/db/schema";
import {
  insertManyWithShortcode,
  insertWithShortcode,
} from "~/server/generic/shortcode/repo/shortcode-utils";
import { createMcpServer } from "~/server/mcp/server";
import { callMcpTool } from "~/server/testing/mcp-test-utils";

import { readProductCatalog } from "./catalog-tables";
import { inputsHashSql } from "./product-groups";

function measureQueries<T>(fn: () => Promise<T>) {
  return withDatabaseOperationMetrics(async (metrics) => {
    const value = await fn();
    return { value, queryCount: metrics.queryCount };
  });
}

function collectPlanNodes(
  plan: unknown,
  nodes: Record<string, unknown>[] = [],
) {
  if (!plan || typeof plan !== "object") return nodes;
  const obj = plan as Record<string, unknown>;
  nodes.push(obj);
  if (Array.isArray(obj.Plans)) {
    for (const child of obj.Plans) collectPlanNodes(child, nodes);
  }
  return nodes;
}

describe("product.group multi-id read and Vendor key lookup", () => {
  const ctx = withTestDb();

  it("draws one resolved color per product in catalog, group and versions", async () => {
    const brand = await insertWithShortcode(ctx.db, "vendor", {
      name: "Quillmoor",
    });
    const category = await insertWithShortcode(ctx.db, "productCategory", {
      name: "Synthetic Filament",
    });
    const tableId = crypto.randomUUID();
    await getDb(ctx.db)
      .insert(catalogTable)
      .values({
        id: tableId,
        categoryId: category.id,
        title: "Filament",
        columns: [{ key: "color", label: "Color", kind: "text" }],
      });
    for (const [brandId, hex] of [
      [null, "#112233"],
      [brand.shortcode, "#445566"],
    ] as const)
      await setColor(
        ctx.db,
        {
          name: "Harbor",
          brandId,
          family: "Blue",
          hex,
          source: "member",
        },
        ctx.actor,
      );
    const groupKey = crypto.randomUUID();
    const add = async (name: string, color: string | null, cell?: string) => {
      const item = await insertWithShortcode(ctx.db, "product", {
        name,
        color,
        brandId: brand.id,
        categoryId: category.id,
      });
      const cells = cell ? { color: { value: cell, from: "name" } } : {};
      await getDb(ctx.db).execute(sql`
        INSERT INTO "ProductCatalogEntry" ("productId", "groupKey", "factsHash", "tableId", "cellsHash", cells)
        SELECT p.id, ${groupKey}::uuid, 'fixture-hash', ${tableId}::uuid, ${inputsHashSql}, ${JSON.stringify(cells)}::jsonb
        FROM "Product" p WHERE p.id = ${item.id}::uuid
      `);
      return item;
    };
    const harbor = await add("Quillmoor PLA Matte A", "Harbor");
    // Stated only in its name, as the table's own Color column recorded it.
    const black = await add("Quillmoor PLA Matte B Black", null, "Black");
    const expected = new Map([
      [
        harbor.shortcode,
        {
          name: "Harbor",
          families: ["Blue"],
          hexes: ["#445566"],
          from: "brand",
        },
      ],
      [
        black.shortcode,
        {
          name: "Black",
          families: ["Black"],
          hexes: ["#242428"],
          from: "family",
        },
      ],
    ]);

    const [table] = (await readProductCatalog(ctx.db, category.id)).tables;
    expect(table).toMatchObject({
      showColorColumn: true,
      showFinishColumn: true,
      specColumns: [],
    });
    const { groups } = await readProductVersions(ctx.db);
    for (const rows of [table!.rows, groups[0]!.versions]) {
      expect(rows).toHaveLength(2);
      for (const row of rows)
        expect(row.color).toMatchObject(expected.get(row.id)!);
    }
    expect(table!.rows.map(({ finish }) => finish)).toEqual(["Matte", "Matte"]);
    const group = await readProductGroup(ctx.db, harbor.id);
    expect(
      group.members.find(({ id }) => id === harbor.shortcode)?.color,
    ).toMatchObject(expected.get(harbor.shortcode)!);

    // Somebody said it has no color, so its name no longer supplies one.
    await appendDecisions(ctx.db, ctx.actor, [
      {
        channel: "assignment",
        kind: "none",
        subject: recordScopeKey("product", harbor.id),
        field: "colorFamily",
        value: null,
      },
    ]);
    const blank = { name: "Harbor", families: [], hexes: [] };
    const [after] = (await readProductCatalog(ctx.db, category.id)).tables;
    const versions = (await readProductVersions(ctx.db)).groups[0]!.versions;
    for (const rows of [
      after!.rows,
      versions,
      (await readProductGroup(ctx.db, harbor.id)).members,
    ])
      expect(
        rows.find(({ id }) => id === harbor.shortcode)?.color,
      ).toMatchObject(blank);
  });

  it("projects common facts, fresh catalog specs, and family prices from stored rows", async () => {
    const brand = await insertWithShortcode(ctx.db, "vendor", {
      name: "Quillmoor",
    });
    const category = await insertWithShortcode(ctx.db, "productCategory", {
      name: "Synthetic Cables",
    });
    const tableId = crypto.randomUUID();
    await getDb(ctx.db)
      .insert(catalogTable)
      .values({
        id: tableId,
        categoryId: category.id,
        title: "Cables",
        columns: [{ key: "material", label: "Material", kind: "text" }],
      });
    const groupKey = crypto.randomUUID();
    const products = [];
    for (const [length, material, cost] of [
      [3, "Nylon", 20],
      [6, "Cotton", 40],
    ] as const) {
      const item = await insertWithShortcode(ctx.db, "product", {
        name: `Quillmoor 10-Pack Cable, ${length} ft, ${material}`,
        brandId: brand.id,
        categoryId: category.id,
      });
      products.push(item);
      await getDb(ctx.db).execute(sql`
        INSERT INTO "ProductCatalogEntry" ("productId", "groupKey", "factsHash", "tableId", "cellsHash", cells)
        SELECT p.id, ${groupKey}::uuid, 'fixture-hash', ${tableId}::uuid, ${inputsHashSql},
          ${JSON.stringify({ material: { value: material, from: "name" } })}::jsonb
        FROM "Product" p WHERE p.id = ${item.id}::uuid
      `);
      await insertWithShortcode(ctx.db, "expense", {
        name: "Synthetic order line",
        productId: item.id,
        cost: moneyToMinor(cost),
        productQuantity: 2,
        date: "2026-11-01",
        lineKind: "principal",
        costType: "materials",
        trade: "other",
      });
    }

    const snapshot = await readProductVersions(ctx.db);
    expect(snapshot.groups[0]?.title).toBe("Quillmoor Cable");
    expect(snapshot.groups[0]?.versions).toEqual([
      expect.objectContaining({
        facts: {
          count: { value: "10-Pack", from: "name" },
          size: { value: "3 ft", from: "name" },
        },
        label: "3 ft",
        missing: [],
        specs: { Material: "Nylon" },
        unitPrice: expect.objectContaining({ price: 1, unit: "each" }),
        purchased: expect.objectContaining({ knownUnitCount: 2 }),
      }),
      expect.objectContaining({ label: "6 ft", specs: { Material: "Cotton" } }),
    ]);
    await getDb(ctx.db)
      .update(product)
      .set({ name: "Quillmoor 10-Pack Cable, 6 ft, Jute" })
      .where(eq(product.id, products[1]!.id));

    const updated = await readProductVersions(ctx.db);
    expect(updated.groups[0]?.versions.map((row) => row.specs)).toEqual([
      { Material: "Nylon" },
      undefined,
    ]);
    const catalog = await readProductCatalog(ctx.db, category.id);
    expect(
      catalog.tables
        .flatMap(({ rows }) => rows)
        .map(({ unitPrice }) => unitPrice?.price),
    ).toEqual([1, 2]);
    const otherCategory = await insertWithShortcode(ctx.db, "productCategory", {
      name: "Synthetic Cables and Fixtures",
    });
    await getDb(ctx.db)
      .update(product)
      .set({ categoryId: otherCategory.id })
      .where(eq(product.id, products[1]!.id));
    const splitCatalog = await readProductCatalog(ctx.db, category.id);
    expect(splitCatalog.tables[0]?.rows[0]?.unitPrice?.price).toBe(1);

    const stored = await getDb(ctx.db)
      .select({ facts: productCatalogEntry.facts })
      .from(productCatalogEntry);
    expect(stored.map(({ facts }) => facts)).toEqual([{}, {}]);
  });

  it("shows a legacy battery count once and uses kg for a dedicated filament table", async () => {
    const brand = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic Workshop",
    });
    const category = await insertWithShortcode(ctx.db, "productCategory", {
      name: "Synthetic Supplies",
    });
    async function family(
      tableTitle: string,
      members: readonly (readonly [name: string, size: string])[],
    ) {
      const groupKey = crypto.randomUUID();
      const tableId = crypto.randomUUID();
      await getDb(ctx.db)
        .insert(catalogTable)
        .values({
          id: tableId,
          categoryId: category.id,
          title: tableTitle,
          columns: [{ key: "size", label: "Size", kind: "text" }],
        });
      const items = [];
      for (const [name, size] of members) {
        const item = await insertWithShortcode(ctx.db, "product", {
          name,
          size,
          brandId: brand.id,
          categoryId: category.id,
        });
        await getDb(ctx.db)
          .insert(productCatalogEntry)
          .values({
            productId: item.id,
            groupKey,
            tableId,
            factsHash: "legacy",
            facts: { amount: { value: size, from: "size" } },
          });
        await insertWithShortcode(ctx.db, "expense", {
          name: "Synthetic order line",
          productId: item.id,
          cost: moneyToMinor(12),
          productQuantity: 1,
          date: "2026-11-01",
          lineKind: "principal",
          costType: "materials",
          trade: "other",
        });
        items.push(item);
      }
      return items;
    }
    const [battery] = await family("Batteries", [
      ["Synthetic AA Battery 4 pack", "4 count"],
      ["Synthetic AA Battery 12 pack", "12 count"],
    ]);
    const [filament] = await family("3D Printer Filament", [
      ["Synthetic PLA Red 1.75 mm", "1 kg"],
      ["Synthetic PLA Blue 2.85 mm", "1 kg"],
    ]);
    const { groups } = await readProductVersions(ctx.db);
    const versions = groups.flatMap(({ versions }) => versions);
    expect(versions.find(({ id }) => id === battery!.shortcode)).toMatchObject({
      facts: { count: { value: "4 count", from: "size" } },
      label: "4 count",
      unitPrice: { price: 3, unit: "each" },
    });
    const batteryVersion = versions.find(({ id }) => id === battery!.shortcode);
    expect(batteryVersion?.facts?.size).toBeUndefined();
    expect(batteryVersion?.facts?.amount).toBeUndefined();
    expect(batteryVersion?.specs?.Size).toBeUndefined();
    const filamentVersion = versions.find(
      ({ id }) => id === filament!.shortcode,
    );
    expect(filamentVersion?.unitPrice).toMatchObject({ price: 12, unit: "kg" });
    expect(filamentVersion?.facts?.size?.value).toBe("1.75 mm");
    expect(filamentVersion?.facts?.amount?.value).toBe("1 kg");
    expect(filamentVersion?.specs?.Size).toBeUndefined();

    const catalog = await readProductCatalog(ctx.db, category.id);
    const rows = catalog.tables.flatMap(({ rows }) => rows);
    expect(
      rows.find(({ id }) => id === filament!.shortcode)?.unitPrice,
    ).toMatchObject({ price: 12, unit: "kg" });
    expect(
      rows.find(({ id }) => id === battery!.shortcode)?.unitPrice,
    ).toMatchObject({ price: 3, unit: "each" });
  });

  const callProductGroup = async (
    input: { id: string } | { ids: string[] },
  ) => {
    const res = await callMcpTool(
      createMcpServer(),
      "product_enrichment_read",
      { action: "group", input },
      { db: ctx.db, actorContext: ctx.actor },
    );
    expect(res.isError).not.toBe(true);
    return res.structuredContent;
  };

  it("returns identical results for multi-id product.group vs single calls, including ungrouped and duplicates", async () => {
    const brandA = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic Mills",
    });
    const [existingGeneric] = await getDb(ctx.db)
      .select({ id: vendor.id })
      .from(vendor)
      .where(eq(vendor.systemKey, "generic-unbranded"))
      .limit(1);
    const genericBrand =
      existingGeneric ??
      (await insertWithShortcode(ctx.db, "vendor", {
        name: "Generic / Unbranded",
        systemKey: "generic-unbranded",
      }));

    const oil8 = await insertWithShortcode(ctx.db, "product", {
      name: "Synthetic Sesame Oil 8 oz",
      brandId: brandA.id,
      size: "8 oz",
    });
    const oil16 = await insertWithShortcode(ctx.db, "product", {
      name: "Synthetic Sesame Oil 16 oz",
      brandId: brandA.id,
      size: "16 oz",
    });
    const soloWithEntry = await insertWithShortcode(ctx.db, "product", {
      name: "Synthetic Solo Salt",
      brandId: brandA.id,
    });
    const ungroupedNoEntry = await insertWithShortcode(ctx.db, "product", {
      name: "Synthetic Plain Bowl",
      brandId: brandA.id,
    });
    const genericItemA = await insertWithShortcode(ctx.db, "product", {
      name: "Synthetic Generic Cord 3 ft",
      brandId: genericBrand.id,
    });
    const genericItemB = await insertWithShortcode(ctx.db, "product", {
      name: "Synthetic Generic Cord 6 ft",
      brandId: genericBrand.id,
    });

    const oilGroupKey = crypto.randomUUID();
    const soloGroupKey = crypto.randomUUID();
    const genericGroupKey = crypto.randomUUID();

    await getDb(ctx.db)
      .insert(productCatalogEntry)
      .values([
        {
          productId: oil8.id,
          groupKey: oilGroupKey,
          facts: { amount: { value: "8 oz", from: "size" } },
          factsHash: "h1",
        },
        {
          productId: oil16.id,
          groupKey: oilGroupKey,
          facts: { amount: { value: "16 oz", from: "size" } },
          factsHash: "h2",
        },
        {
          productId: soloWithEntry.id,
          groupKey: soloGroupKey,
          facts: {},
          factsHash: "h3",
        },
        {
          productId: genericItemA.id,
          groupKey: genericGroupKey,
          facts: { size: { value: "3 ft", from: "name" } },
          factsHash: "h4",
        },
        {
          productId: genericItemB.id,
          groupKey: genericGroupKey,
          facts: { size: { value: "6 ft", from: "name" } },
          factsHash: "h5",
        },
      ]);

    const targets = [
      oil8,
      ungroupedNoEntry,
      oil16,
      soloWithEntry,
      genericItemA,
      oil8, // duplicate
    ];

    const multi = productGroupsOut.parse(
      await callProductGroup({
        ids: targets.map((p) => p.shortcode),
      }),
    );

    const singles = [];
    for (const target of targets) {
      singles.push(
        productGroupOut.parse(await callProductGroup({ id: target.shortcode })),
      );
    }

    expect(multi.results).toEqual(singles);
    expect(multi.results[0]?.members.map((m) => m.id)).toEqual([
      oil8.shortcode,
      oil16.shortcode,
    ]);
    expect(multi.results[1]?.members).toEqual([]);
    expect(multi.results[3]?.members).toEqual([]);
    expect(multi.results[4]?.members).toEqual([]);
    expect(multi.results[5]).toEqual(multi.results[0]);
  });

  it("loads 25 products in constant queries (both ungrouped and mixed) and avoids scanning Vendor", async () => {
    // Seed enough synthetic vendors with realistic row width (~50 heap pages)
    // so PostgreSQL's cost model genuinely chooses an index lookup over a Seq Scan.
    const vendorPadding = "synthetic vendor notes ".repeat(80);
    const vendors = await insertManyWithShortcode(
      ctx.db,
      "vendor",
      Array.from({ length: 200 }, (_, i) => ({
        name: `Synthetic Vendor ${String(i + 1).padStart(3, "0")}`,
        notes: vendorPadding,
      })),
    );
    const mainBrand = vendors[0]!;
    const products = await insertManyWithShortcode(
      ctx.db,
      "product",
      Array.from({ length: 25 }, (_, i) => ({
        name: `Synthetic Pantry Goods ${String(i + 1).padStart(2, "0")}`,
        brandId: mainBrand.id,
        size: `${i + 1} oz`,
      })),
    );
    await getDb(ctx.db).execute(
      sql`ANALYZE "Vendor", "Product", "ProductCatalogEntry"`,
    );

    const allCodes = products.map((p) => p.shortcode);
    const allIds = products.map((p) => p.id);

    // 1) All 25 ungrouped: 25 single MCP calls vs 1 multi-id MCP call (and direct repo check).
    const repoUngrouped25 = await measureQueries(() =>
      readProductGroups(ctx.db, allIds),
    );
    expect(repoUngrouped25.queryCount).toBe(1);

    const singles25Ungrouped = await measureQueries(async () => {
      for (const id of allCodes) {
        await callProductGroup({ id });
      }
    });
    const batch25Ungrouped = await measureQueries(() =>
      callProductGroup({ ids: allCodes }),
    );
    const batch5Ungrouped = await measureQueries(() =>
      callProductGroup({ ids: allCodes.slice(0, 5) }),
    );
    expect(batch25Ungrouped.queryCount).toBe(batch5Ungrouped.queryCount);
    expect(batch25Ungrouped.queryCount).toBeLessThan(
      singles25Ungrouped.queryCount / 10,
    );

    // 2) Put 4 of the 25 into 2 groups, keep 21 ungrouped.
    const g1 = crypto.randomUUID();
    const g2 = crypto.randomUUID();
    await getDb(ctx.db)
      .insert(productCatalogEntry)
      .values([
        {
          productId: products[0]!.id,
          groupKey: g1,
          facts: { amount: { value: "1 oz", from: "size" } },
          factsHash: "g1a",
        },
        {
          productId: products[1]!.id,
          groupKey: g1,
          facts: { amount: { value: "2 oz", from: "size" } },
          factsHash: "g1b",
        },
        {
          productId: products[2]!.id,
          groupKey: g2,
          facts: { amount: { value: "3 oz", from: "size" } },
          factsHash: "g2a",
        },
        {
          productId: products[3]!.id,
          groupKey: g2,
          facts: { amount: { value: "4 oz", from: "size" } },
          factsHash: "g2b",
        },
      ]);

    const singles25Mixed = await measureQueries(async () => {
      const out = [];
      for (const id of allCodes) {
        out.push(await callProductGroup({ id }));
      }
      return out;
    });
    const batch25Mixed = await measureQueries(() =>
      callProductGroup({ ids: allCodes }),
    );
    expect(productGroupsOut.parse(batch25Mixed.value).results).toEqual(
      singles25Mixed.value,
    );
    expect(batch25Mixed.queryCount).toBeLessThan(singles25Mixed.queryCount / 5);

    // Verify repo-level readProductGroups(5) === readProductGroups(25) query count when both touch groups.
    const repo5 = await measureQueries(() =>
      readProductGroups(ctx.db, allIds.slice(0, 5)),
    );
    const repo25 = await measureQueries(() =>
      readProductGroups(ctx.db, allIds),
    );
    expect(repo25.queryCount).toBe(repo5.queryCount);

    // 3) Verify EXPLAIN plan looks up Vendor by primary key (never Seq Scan on "Vendor").
    const explainRes = await getDb(ctx.db).execute<Record<string, unknown>>(sql`
      EXPLAIN (FORMAT JSON)
      SELECT own.id, own.shortcode, own."brandId",
        CASE WHEN brand.id IS NOT NULL THEN held."groupKey" ELSE NULL END AS "groupKey"
      FROM "Product" own
      LEFT JOIN "ProductCatalogEntry" held ON held."productId" = own.id
      LEFT JOIN LATERAL (
        SELECT v.id
        FROM "Vendor" v
        WHERE v.id = own."brandId" AND ${namesMakerSql("v")}
        LIMIT 1
      ) brand ON held."groupKey" IS NOT NULL AND own."brandId" IS NOT NULL
      WHERE own.id = ANY(${uuidArrayParam([products[0]!.id])}) AND ${notDeleted("own")}
    `);
    const planJson = z
      .array(z.object({ Plan: z.unknown() }))
      .parse(explainRes.rows[0]?.["QUERY PLAN"]);
    const nodes = collectPlanNodes(planJson[0]?.Plan);
    const vendorNodes = nodes.filter(
      (node) => node["Relation Name"] === "Vendor",
    );
    expect(vendorNodes.length).toBeGreaterThan(0);
    for (const node of vendorNodes) {
      expect(node["Node Type"]).toMatch(/Index/);
      expect(String(node["Index Cond"] ?? "")).toContain("id =");
    }

    // Confirm single readProductGroup still works for a deleted product (throws PRODUCT_NOT_FOUND).
    await getDb(ctx.db)
      .update(product)
      .set({ deletedAt: new Date() })
      .where(sql`id = ${products[24]!.id}::uuid`);
    await expect(readProductGroup(ctx.db, products[24]!.id)).rejects.toThrow(
      "Product not found",
    );
  });

  it("compares live averages across Sizes, Versions and Catalog right after writes without publication", async () => {
    const brand = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic Harvest",
    });
    const catA = await insertWithShortcode(ctx.db, "productCategory", {
      name: "Synthetic Grains",
    });
    const catB = await insertWithShortcode(ctx.db, "productCategory", {
      name: "Synthetic Bulk Grains",
    });
    const [serviceParent] = await getDb(ctx.db)
      .select({ id: productCategory.id })
      .from(productCategory)
      .where(eq(productCategory.feature, "services"))
      .limit(1);
    const serviceCat = await insertWithShortcode(ctx.db, "productCategory", {
      name: "Synthetic Care Plans",
      parentId: serviceParent?.id ?? null,
      feature: serviceParent ? null : "services",
    });

    const addGrouped = async (
      groupKey: string,
      input: {
        name: string;
        size?: string | null;
        categoryId: typeof catA.id;
        facts?: Record<string, { value: string; from: "name" | "size" }>;
      },
    ) => {
      const item = await insertWithShortcode(ctx.db, "product", {
        name: input.name,
        size: input.size ?? null,
        brandId: brand.id,
        categoryId: input.categoryId,
      });
      await getDb(ctx.db)
        .insert(productCatalogEntry)
        .values({
          productId: item.id,
          groupKey,
          facts: input.facts ?? {},
          factsHash: "live-avg-fixture",
        });
      return item;
    };

    const grainKey = crypto.randomUUID();
    // $4 paid + $6 saved => $5/oz average (while lastPaid stays $4).
    const averaged = await addGrouped(grainKey, {
      name: "Synthetic Harvest Oats 1 oz",
      size: "1 oz",
      categoryId: catA.id,
      facts: { amount: { value: "1 oz", from: "size" } },
    });
    await insertWithShortcode(ctx.db, "expense", {
      name: "Synthetic oats order",
      productId: averaged.id,
      cost: moneyToMinor(4),
      productQuantity: 1,
      date: "2026-11-01",
      lineKind: "principal",
      costType: "materials",
      trade: "other",
    });
    const savedSix = await insertWithShortcode(ctx.db, "price", {
      productId: averaged.id,
      vendorId: brand.id,
      price: moneyToMinor(6),
      amountValue: 1,
      amountUnit: "each",
      estimated: false,
      seenOn: "2026-11-02",
    });

    // Priced only per lb with no stated size ($32/lb => $2/oz).
    const perLb = await addGrouped(grainKey, {
      name: "Synthetic Harvest Oats Bulk",
      size: null,
      categoryId: catB.id,
    });
    await insertWithShortcode(ctx.db, "expense", {
      name: "Synthetic bulk oats order",
      productId: perLb.id,
      cost: moneyToMinor(32),
      productQuantity: 1,
      productQuantityUnit: "lb",
      date: "2026-11-01",
      lineKind: "principal",
      costType: "materials",
      trade: "other",
    });

    // Genuine $0 saved Price ($0/oz) in catA, no expense.
    const freeSample = await addGrouped(grainKey, {
      name: "Synthetic Harvest Oats Sample 1 oz",
      size: "1 oz",
      categoryId: catA.id,
      facts: { amount: { value: "1 oz", from: "size" } },
    });
    await insertWithShortcode(ctx.db, "price", {
      productId: freeSample.id,
      vendorId: brand.id,
      price: 0n,
      amountValue: 1,
      amountUnit: "each",
      estimated: false,
      seenOn: "2026-11-03",
    });

    // Estimate-only ($8 for 1 oz => $8/oz) in catB, no expense.
    const estimated = await addGrouped(grainKey, {
      name: "Synthetic Harvest Oats Reserve 1 oz",
      size: "1 oz",
      categoryId: catB.id,
      facts: { amount: { value: "1 oz", from: "size" } },
    });
    await insertWithShortcode(ctx.db, "price", {
      productId: estimated.id,
      vendorId: brand.id,
      price: moneyToMinor(8),
      amountValue: 1,
      amountUnit: "each",
      estimated: true,
      seenOn: "2026-11-04",
    });

    // Missing size (priced per each, no size) => stays null.
    const missingSize = await addGrouped(grainKey, {
      name: "Synthetic Harvest Oats Tin",
      size: null,
      categoryId: catA.id,
    });
    await insertWithShortcode(ctx.db, "expense", {
      name: "Synthetic tin order",
      productId: missingSize.id,
      cost: moneyToMinor(9),
      productQuantity: 1,
      date: "2026-11-01",
      lineKind: "principal",
      costType: "materials",
      trade: "other",
    });

    // Service family => unitPrice always stays null across all three views.
    const serviceKey = crypto.randomUUID();
    const svc1 = await addGrouped(serviceKey, {
      name: "Synthetic Harvest Care 16 oz",
      size: "16 oz",
      categoryId: serviceCat.id,
      facts: { amount: { value: "16 oz", from: "size" } },
    });
    const svc2 = await addGrouped(serviceKey, {
      name: "Synthetic Harvest Care 32 oz",
      size: "32 oz",
      categoryId: serviceCat.id,
      facts: { amount: { value: "32 oz", from: "size" } },
    });
    for (const svc of [svc1, svc2]) {
      await insertWithShortcode(ctx.db, "price", {
        productId: svc.id,
        vendorId: brand.id,
        price: moneyToMinor(16),
        amountValue: 1,
        amountUnit: "each",
        estimated: false,
        seenOn: "2026-11-01",
      });
    }

    // No derived publication ran — every read must reflect live writes immediately.
    const group = await readProductGroup(ctx.db, averaged.id);
    const byId = new Map(group.members.map((m) => [m.id, m]));
    expect(byId.get(averaged.shortcode)?.lastPaid?.price).toBe(4);
    expect(byId.get(averaged.shortcode)?.unitPrice?.price).toBeCloseTo(5, 5);
    expect(byId.get(averaged.shortcode)?.unitPrice?.unit).toBe("oz");
    expect(byId.get(perLb.shortcode)?.unitPrice?.price).toBeCloseTo(2, 5);
    expect(byId.get(freeSample.shortcode)?.unitPrice).toMatchObject({
      price: 0,
      unit: "oz",
    });
    expect(byId.get(estimated.shortcode)?.unitPrice?.price).toBeCloseTo(8, 5);
    expect(byId.get(missingSize.shortcode)?.unitPrice).toBeNull();

    const expectedServiceIds = [svc1.shortcode, svc2.shortcode].sort((a, b) =>
      a.localeCompare(b),
    );
    const svcGroup = await readProductGroup(ctx.db, svc1.id);
    expect(
      svcGroup.members.map((m) => m.id).sort((a, b) => a.localeCompare(b)),
    ).toEqual(expectedServiceIds);
    expect(svcGroup.members.every((m) => m.unitPrice === null)).toBe(true);

    // Versions and Catalog (across categories catA and catB) agree on averages & Low/High badges.
    const versions = await readProductVersions(ctx.db);
    const grainVersions = versions.groups
      .flatMap((g) => g.versions)
      .filter((v) =>
        [
          averaged.shortcode,
          perLb.shortcode,
          freeSample.shortcode,
          estimated.shortcode,
          missingSize.shortcode,
        ].includes(v.id),
      );
    expect(
      grainVersions.find((v) => v.id === averaged.shortcode)?.unitPrice?.price,
    ).toBeCloseTo(5, 5);
    const serviceVersions = versions.groups
      .flatMap((g) => g.versions)
      .filter((v) => v.id === svc1.shortcode || v.id === svc2.shortcode);
    expect(
      serviceVersions.map((v) => v.id).sort((a, b) => a.localeCompare(b)),
    ).toEqual(expectedServiceIds);
    expect(serviceVersions.every((v) => v.unitPrice === null)).toBe(true);

    const [catalogA, catalogB, serviceCatalog] = await Promise.all([
      readProductCatalog(ctx.db, catA.id),
      readProductCatalog(ctx.db, catB.id),
      readProductCatalog(ctx.db, serviceCat.id),
    ]);
    const serviceCatalogRows = serviceCatalog.tables
      .flatMap((t) => t.rows)
      .filter((r) => r.id === svc1.shortcode || r.id === svc2.shortcode);
    expect(
      serviceCatalogRows.map((r) => r.id).sort((a, b) => a.localeCompare(b)),
    ).toEqual(expectedServiceIds);
    expect(serviceCatalogRows.every((r) => r.unitPrice == null)).toBe(true);
    const rowsA = catalogA.tables.flatMap((t) => t.rows);
    const rowsB = catalogB.tables.flatMap((t) => t.rows);
    expect(rowsA.find((r) => r.id === freeSample.shortcode)).toMatchObject({
      lastPrice: null,
      unitPrice: { price: 0, unit: "oz" },
      unitPricePosition: "Low",
    });
    expect(rowsB.find((r) => r.id === estimated.shortcode)).toMatchObject({
      lastPrice: null,
      unitPrice: { price: 8, unit: "oz" },
      unitPricePosition: "High",
    });
    expect(rowsA.find((r) => r.id === averaged.shortcode)).toMatchObject({
      lastPrice: 4,
      lastPricePosition: "Low",
    });
    expect(
      rowsA.find((r) => r.id === averaged.shortcode)?.unitPrice?.price,
    ).toBeCloseTo(5, 5);
    expect(
      rowsA.find((r) => r.id === averaged.shortcode)?.unitPricePosition,
    ).toBeUndefined();

    // Mutate the saved Price ($6 -> $10) without running publication; average jumps immediately from $5 to $7.
    await getDb(ctx.db)
      .update(price)
      .set({ price: moneyToMinor(10) })
      .where(eq(price.id, savedSix.id));
    const refreshed = await readProductGroup(ctx.db, averaged.id);
    expect(
      refreshed.members.find((m) => m.id === averaged.shortcode)?.unitPrice
        ?.price,
    ).toBeCloseTo(7, 5);
  });

  it("picks the same comparison unit and prices in Versions, Sizes and Catalog even with a Net weight spec", async () => {
    const brand = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic Millworks",
    });
    const category = await insertWithShortcode(ctx.db, "productCategory", {
      name: "Synthetic Dry Goods",
    });
    const tableId = crypto.randomUUID();
    await getDb(ctx.db)
      .insert(catalogTable)
      .values({
        id: tableId,
        categoryId: category.id,
        title: "Dry Goods",
        columns: [{ key: "net_weight", label: "Net weight", kind: "mass" }],
      });

    const groupKey = crypto.randomUUID();
    const addMember = async (
      name: string,
      priceDollars: number,
      cells: Record<string, { value: string; from: "name" | "size" }> = {},
    ) => {
      const item = await insertWithShortcode(ctx.db, "product", {
        name,
        brandId: brand.id,
        categoryId: category.id,
      });
      await getDb(ctx.db).execute(sql`
        INSERT INTO "ProductCatalogEntry" ("productId", "groupKey", "factsHash", "tableId", "cellsHash", cells)
        SELECT p.id, ${groupKey}::uuid, 'fixture-hash', ${tableId}::uuid, ${inputsHashSql}, ${JSON.stringify(cells)}::jsonb
        FROM "Product" p WHERE p.id = ${item.id}::uuid
      `);
      await insertWithShortcode(ctx.db, "price", {
        productId: item.id,
        vendorId: brand.id,
        price: moneyToMinor(priceDollars),
        amountValue: 1,
        amountUnit: "each",
        estimated: false,
        seenOn: "2026-11-10",
      });
      return item;
    };

    const fourPack = await addMember(
      "Synthetic Millworks Mix 4 pack 8 oz (227 g)",
      12,
      { net_weight: { value: "227 g", from: "name" } },
    );
    const sixPack = await addMember("Synthetic Millworks Mix 6 pack 8 oz", 18);
    const eightPack = await addMember(
      "Synthetic Millworks Mix 8 pack 8 oz",
      16,
    );
    const oneLb = await addMember("Synthetic Millworks Mix 1 lb", 16);
    const twoLb = await addMember("Synthetic Millworks Mix 2 lb", 24);

    const [group, versions, catalog] = await Promise.all([
      readProductGroup(ctx.db, fourPack.id),
      readProductVersions(ctx.db),
      readProductCatalog(ctx.db, category.id),
    ]);

    const versionRows = versions.groups
      .flatMap((g) => g.versions)
      .filter((v) =>
        [
          fourPack.shortcode,
          sixPack.shortcode,
          eightPack.shortcode,
          oneLb.shortcode,
          twoLb.shortcode,
        ].includes(v.id),
      );
    const catalogRows = catalog.tables
      .flatMap((t) => t.rows)
      .filter((r) =>
        [
          fourPack.shortcode,
          sixPack.shortcode,
          eightPack.shortcode,
          oneLb.shortcode,
          twoLb.shortcode,
        ].includes(r.id),
      );

    // Spec enrichment still applies to Versions display facts.
    const fourPackVersion = versionRows.find(
      (v) => v.id === fourPack.shortcode,
    );
    expect(fourPackVersion?.specs?.["Net weight"]).toBe("227 g");
    expect(fourPackVersion?.facts?.amount?.value).toBe("227 g");

    // All three readers pick the exact same unit ("each") and prices.
    const summarize = (
      rows: readonly {
        id: string;
        unitPrice?: { price: number; unit: string; label: string } | null;
      }[],
    ) =>
      new Map(
        rows.map((r) => [
          r.id,
          r.unitPrice
            ? {
                unit: r.unitPrice.unit,
                price: Number(r.unitPrice.price.toFixed(4)),
                label: r.unitPrice.label,
              }
            : null,
        ]),
      );

    const expected = new Map([
      [fourPack.shortcode, { unit: "each", price: 3, label: "$3/ea" }],
      [sixPack.shortcode, { unit: "each", price: 3, label: "$3/ea" }],
      [eightPack.shortcode, { unit: "each", price: 2, label: "$2/ea" }],
      [oneLb.shortcode, null],
      [twoLb.shortcode, null],
    ]);

    expect(summarize(group.members)).toEqual(expected);
    expect(summarize(versionRows)).toEqual(expected);
    expect(summarize(catalogRows)).toEqual(expected);

    // Second family where the Net weight spec resolves an ambiguous title amount
    // (two weights in title => non-spec pricingFacts leaves amount unset, while
    // spec-enriched display facts set amount = "32 oz"). All three readers must
    // still pick "each" identically.
    const secondGroupKey = crypto.randomUUID();
    const addSecond = async (
      name: string,
      priceDollars: number,
      cells: Record<string, { value: string; from: "name" | "size" }> = {},
    ) => {
      const item = await insertWithShortcode(ctx.db, "product", {
        name,
        brandId: brand.id,
        categoryId: category.id,
      });
      await getDb(ctx.db).execute(sql`
        INSERT INTO "ProductCatalogEntry" ("productId", "groupKey", "factsHash", "tableId", "cellsHash", cells)
        SELECT p.id, ${secondGroupKey}::uuid, 'fixture-hash', ${tableId}::uuid, ${inputsHashSql}, ${JSON.stringify(cells)}::jsonb
        FROM "Product" p WHERE p.id = ${item.id}::uuid
      `);
      await insertWithShortcode(ctx.db, "price", {
        productId: item.id,
        vendorId: brand.id,
        price: moneyToMinor(priceDollars),
        amountValue: 1,
        amountUnit: "each",
        estimated: false,
        seenOn: "2026-11-10",
      });
      return item;
    };

    const specPack4 = await addSecond(
      "Synthetic Millworks Pouch 4 pack, 8 oz per pouch, 32 oz",
      12,
      { net_weight: { value: "32 oz", from: "name" } },
    );
    const specPack6 = await addSecond("Synthetic Millworks Pouch 6 pack", 18);
    const specPack8 = await addSecond("Synthetic Millworks Pouch 8 pack", 16);
    const spec1Lb = await addSecond("Synthetic Millworks Pouch 1 lb", 16);
    const spec2Lb = await addSecond("Synthetic Millworks Pouch 2 lb", 24);

    const [group2, versions2, catalog2] = await Promise.all([
      readProductGroup(ctx.db, specPack4.id),
      readProductVersions(ctx.db),
      readProductCatalog(ctx.db, category.id),
    ]);
    const secondIds = [
      specPack4.shortcode,
      specPack6.shortcode,
      specPack8.shortcode,
      spec1Lb.shortcode,
      spec2Lb.shortcode,
    ];
    const versionRows2 = versions2.groups
      .flatMap((g) => g.versions)
      .filter((v) => secondIds.includes(v.id));
    const catalogRows2 = catalog2.tables
      .flatMap((t) => t.rows)
      .filter((r) => secondIds.includes(r.id));

    const specPack4Version = versionRows2.find(
      (v) => v.id === specPack4.shortcode,
    );
    expect(specPack4Version?.specs?.["Net weight"]).toBe("32 oz");
    expect(specPack4Version?.facts?.amount?.value).toBe("32 oz");

    const expected2 = new Map([
      [specPack4.shortcode, { unit: "each", price: 3, label: "$3/ea" }],
      [specPack6.shortcode, { unit: "each", price: 3, label: "$3/ea" }],
      [specPack8.shortcode, { unit: "each", price: 2, label: "$2/ea" }],
      [spec1Lb.shortcode, null],
      [spec2Lb.shortcode, null],
    ]);
    expect(summarize(group2.members)).toEqual(expected2);
    expect(summarize(versionRows2)).toEqual(expected2);
    expect(summarize(catalogRows2)).toEqual(expected2);
  });
});
