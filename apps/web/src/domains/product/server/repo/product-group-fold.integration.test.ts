import { systemActor } from "@cubby/schemas/context";
import { fieldValueOf } from "@cubby/schemas/field-envelope";
import type { ProductId, VendorId } from "@cubby/schemas/identifiers";
import {
  listGroupDiffSchema,
  listGroupFoldSchema,
} from "@cubby/schemas/pagination";
import type { ProductGroupFacts } from "@cubby/schemas/product-group";
import { testUserId } from "@cubby/schemas/testing";
import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";
import { z } from "zod";

import { productScaffold } from "~/domains/product/server/repo/list-scaffold";
import { attachProductComponents } from "~/domains/product/server/repo/product-components";
import { productGroupFoldConfig } from "~/domains/product/server/repo/product-group-fold";
import {
  readProductGroup,
  readProductVersions,
} from "~/domains/product/server/repo/product-group-read";
import { loadEntityListSchemas } from "~/entity/model/read-schemas/loaders";
import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { product, productCatalogEntry } from "~/server/db/schema";
import { listOperations } from "~/server/entity-kernel/list-operations";
import { buildKernelContext } from "~/server/entity-kernel/reference-universe.fixtures";
import { refreshSearchDocuments } from "~/server/generic/search/repo/search-document";
import { findGroupedSearchHits } from "~/server/generic/search/service/search-grouping.service";
import { findSearchHits } from "~/server/generic/search/service/search.service";
import { insertWithShortcode } from "~/server/generic/shortcode/repo/shortcode-utils";
import { systemPrincipal } from "~/server/http/authenticate";
import { requireActor } from "~/server/http/request-context";
import { createOperationDispatch } from "~/server/operation-runtime/operation-dispatch.server";
import { drainStoredDerived } from "~/server/testing/background-queue";
import { savePriceFixture } from "~/server/testing/repo.fixtures";
import { createTestRequestContext } from "~/server/testing/request-context";

const foldedPageSchema = z.object({
  items: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      groupFold: listGroupFoldSchema,
      groupDiff: listGroupDiffSchema,
    }),
  ),
  meta: z.object({
    totalCount: z.number().optional(),
    hasNextPage: z.boolean(),
  }),
});

async function seedProduct(
  db: Database,
  input: {
    name: string;
    brandId: VendorId | null;
    price?: number | null;
    size?: string | null;
    color?: string | null;
    createdAt?: Date;
  },
) {
  const seeded = await insertWithShortcode(db, "product", {
    name: input.name,
    brandId: input.brandId,
    size: input.size ?? null,
    color: input.color ?? null,
    ...(input.createdAt ? { createdAt: input.createdAt } : {}),
  });
  if (input.price != null)
    await savePriceFixture(db, seeded, input.price, systemActor());
  return seeded;
}

async function putCatalogEntry(
  db: Database,
  productId: ProductId,
  groupKey: string | null,
  facts: ProductGroupFacts,
) {
  await getDb(db).insert(productCatalogEntry).values({
    productId,
    groupKey,
    facts,
    factsHash: "test-hash",
    answerHash: null,
    runId: null,
  });
}

describe("product list server-side group folding", () => {
  const ctx = withTestDb();

  it("labels legacy duplicate count facts once in the expanded group", async () => {
    const brand = await insertWithShortcode(ctx.db, "vendor", {
      name: "Example battery brand",
    });
    const groupKey = crypto.randomUUID();
    const members = await Promise.all(
      [4, 12].map(async (count) => {
        const size = `${count} count`;
        const member = await seedProduct(ctx.db, {
          name: `Example batteries, ${size}`,
          brandId: brand.id,
          size,
        });
        const stored = { value: size, from: "size" } as const;
        await putCatalogEntry(ctx.db, member.id, groupKey, {
          amount: stored,
          size: stored,
        });
        return member;
      }),
    );
    const ids = members.map(({ id }) => id);
    const diffs = await productGroupFoldConfig.memberDiffs?.(ctx.db, ids);
    expect(ids.map((id) => diffs?.get(id))).toEqual(["4 count", "12 count"]);
  });

  it("folds groups by active sort across directions, filters, paging, and single-member groups", async () => {
    const bramble = await insertWithShortcode(ctx.db, "vendor", {
      name: "Bramble & Co",
    });
    const trellis = await insertWithShortcode(ctx.db, "vendor", {
      name: "Trellis Craft",
    });

    const oilKey = crypto.randomUUID();
    const mugKey = crypto.randomUUID();

    // Group 1 (sizes only): 3 olive oil bottles under Bramble & Co
    const oilSmall = await seedProduct(ctx.db, {
      name: "Bramble Olive Oil 16 oz",
      brandId: bramble.id,
      price: 12,
      size: "16 oz",
      createdAt: new Date("2026-01-01T12:00:00Z"),
    });
    const oilMed = await seedProduct(ctx.db, {
      name: "Bramble Olive Oil 32 oz",
      brandId: bramble.id,
      price: 21,
      size: "32 oz",
      createdAt: new Date("2026-01-02T12:00:00Z"),
    });
    const oilLarge = await seedProduct(ctx.db, {
      name: "Bramble Olive Oil 64 oz",
      brandId: bramble.id,
      price: 38,
      size: "64 oz",
      createdAt: new Date("2026-01-03T12:00:00Z"),
    });

    // Group 2 (versions: colors differ): 2 mugs under Bramble & Co
    const mugBlue = await seedProduct(ctx.db, {
      name: "Bramble Stoneware Mug Blue",
      brandId: bramble.id,
      price: 18,
      color: "Blue",
      createdAt: new Date("2026-01-04T00:00:00Z"),
    });
    const mugSlate = await seedProduct(ctx.db, {
      name: "Bramble Stoneware Mug Slate",
      brandId: bramble.id,
      price: 16,
      color: "Slate",
      createdAt: new Date("2026-01-05T00:00:00Z"),
    });

    // Ungrouped product under Bramble & Co
    const soloSalt = await seedProduct(ctx.db, {
      name: "Bramble Sea Salt",
      brandId: bramble.id,
      price: 9,
      createdAt: new Date("2026-01-06T00:00:00Z"),
    });

    // Different brand reusing oilKey UUID: must NEVER fold with Bramble's oilKey
    const otherBrand = await seedProduct(ctx.db, {
      name: "Trellis Mineral Oil 16 oz",
      brandId: trellis.id,
      price: 14,
      size: "16 oz",
      createdAt: new Date("2026-01-07T00:00:00Z"),
    });

    // No-brand product: never folds
    const unbranded = await seedProduct(ctx.db, {
      name: "Loose Brass Washer",
      brandId: null,
      price: 2,
      createdAt: new Date("2026-01-08T00:00:00Z"),
    });

    await putCatalogEntry(ctx.db, oilSmall.id, oilKey, {
      amount: { value: "16 oz", from: "size" },
    });
    await putCatalogEntry(ctx.db, oilMed.id, oilKey, {
      amount: { value: "32 oz", from: "size" },
    });
    await putCatalogEntry(ctx.db, oilLarge.id, oilKey, {
      amount: { value: "64 oz", from: "size" },
    });
    await putCatalogEntry(ctx.db, mugBlue.id, mugKey, {
      color: { value: "Blue", from: "color" },
    });
    await putCatalogEntry(ctx.db, mugSlate.id, mugKey, {
      color: { value: "Slate", from: "color" },
    });
    await putCatalogEntry(ctx.db, soloSalt.id, null, {});
    await putCatalogEntry(ctx.db, otherBrand.id, oilKey, {
      amount: { value: "16 oz", from: "size" },
    });

    // Price sorts read the stored price.
    await drainStoredDerived(ctx.db);

    // Through the endpoint and the browser's own row schema: the request is
    // parsed twice and the page once, and a field any of them omits is dropped.
    const { selectedListOutput } = await loadEntityListSchemas("product");
    const apiContext = requireActor(
      createTestRequestContext(ctx.db, {
        auth: { userId: testUserId("test-user-id") },
      }),
    );
    const { handleOperationRequest } = createOperationDispatch({
      authenticate: async () =>
        systemPrincipal(apiContext, { channel: "cli", credential: "api-key" }),
    });
    const list = async (input: Record<string, unknown>) => {
      const response = await handleOperationRequest(
        new Request("https://cubby.example/api/operations/entity.list", {
          method: "POST",
          body: JSON.stringify({
            operation: "entity.list",
            input: {
              entity: "product",
              fields: ["id", "name", "price"],
              ...input,
            },
          }),
          headers: {
            "content-type": "application/json",
            origin: "https://cubby.example",
          },
        }),
      );
      const { data } = z
        .object({ data: z.unknown() })
        .parse(await response.json());
      return foldedPageSchema.parse(selectedListOutput.parse(data));
    };

    // 1. Flat read stays unchanged: all 8 products, zero groupFold metadata
    const flat = await list({
      filters: {},
      sort: [{ orderBy: "name", direction: "asc" }],
      pagination: { pageIndex: 0, pageSize: 50 },
      includeCount: true,
    });
    expect(flat.meta.totalCount).toBe(8);
    expect(flat.items).toHaveLength(8);
    expect(flat.items.every((item) => item.groupFold === undefined)).toBe(true);

    // 2. Folded read, name ASC: 5 leaders
    const byNameAsc = await list({
      filters: {},
      foldGroups: true,
      sort: [{ orderBy: "name", direction: "asc" }],
      pagination: { pageIndex: 0, pageSize: 50 },
      includeCount: true,
    });
    expect(byNameAsc.meta.totalCount).toBe(5);
    expect(byNameAsc.items.map((item) => item.name)).toEqual([
      "Bramble Olive Oil 16 oz",
      "Bramble Sea Salt",
      "Bramble Stoneware Mug Blue",
      "Loose Brass Washer",
      "Trellis Mineral Oil 16 oz",
    ]);
    expect(byNameAsc.items[0]?.groupFold).toEqual({
      count: 3,
      kind: "sizes",
    });
    expect(byNameAsc.items[1]?.groupFold).toBeUndefined();
    expect(byNameAsc.items[2]?.groupFold).toEqual({
      count: 2,
      kind: "versions",
    });
    // Different brand with same UUID stays separate and unfolded
    expect(byNameAsc.items[4]?.groupFold).toBeUndefined();

    // 3. Folded read, name DESC: leaders flip to highest-ranked under DESC (64 oz, Slate)
    const byNameDesc = await list({
      filters: {},
      foldGroups: true,
      sort: [{ orderBy: "name", direction: "desc" }],
      pagination: { pageIndex: 0, pageSize: 50 },
      includeCount: true,
    });
    expect(byNameDesc.meta.totalCount).toBe(5);
    expect(byNameDesc.items.map((item) => item.name)).toEqual([
      "Trellis Mineral Oil 16 oz",
      "Loose Brass Washer",
      "Bramble Stoneware Mug Slate",
      "Bramble Sea Salt",
      "Bramble Olive Oil 64 oz",
    ]);
    expect(byNameDesc.items[2]?.groupFold).toEqual({
      count: 2,
      kind: "versions",
    });
    expect(byNameDesc.items[4]?.groupFold).toEqual({
      count: 3,
      kind: "sizes",
    });

    // 4. Folded read, price ASC vs DESC
    const byPriceAsc = await list({
      filters: {},
      foldGroups: true,
      sort: [{ orderBy: "price", direction: "asc" }],
      pagination: { pageIndex: 0, pageSize: 50 },
      includeCount: true,
    });
    expect(byPriceAsc.items.map((item) => item.name)).toEqual([
      "Loose Brass Washer",
      "Bramble Sea Salt",
      "Bramble Olive Oil 16 oz",
      "Trellis Mineral Oil 16 oz",
      "Bramble Stoneware Mug Slate",
    ]);
    const byPriceDesc = await list({
      filters: {},
      foldGroups: true,
      sort: [{ orderBy: "price", direction: "desc" }],
      pagination: { pageIndex: 0, pageSize: 50 },
      includeCount: true,
    });
    expect(byPriceDesc.items.map((item) => item.name)).toEqual([
      "Bramble Olive Oil 64 oz",
      "Bramble Stoneware Mug Blue",
      "Trellis Mineral Oil 16 oz",
      "Bramble Sea Salt",
      "Loose Brass Washer",
    ]);

    // 5. Folded read, createdAt DESC
    const byCreatedDesc = await list({
      filters: {},
      foldGroups: true,
      sort: [{ orderBy: "createdAt", direction: "desc" }],
      pagination: { pageIndex: 0, pageSize: 50 },
      includeCount: true,
    });
    expect(byCreatedDesc.items.map((item) => item.name)).toEqual([
      "Loose Brass Washer",
      "Trellis Mineral Oil 16 oz",
      "Bramble Sea Salt",
      "Bramble Stoneware Mug Slate",
      "Bramble Olive Oil 64 oz",
    ]);

    // 6. Filter that leaves ONLY ONE member of a group matching: must NOT fold
    const singleMemberMatch = await list({
      filters: { nameFilter: "64 oz" },
      foldGroups: true,
      sort: [{ orderBy: "name", direction: "asc" }],
      pagination: { pageIndex: 0, pageSize: 50 },
      includeCount: true,
    });
    expect(singleMemberMatch.meta.totalCount).toBe(1);
    expect(singleMemberMatch.items).toHaveLength(1);
    expect(singleMemberMatch.items[0]?.name).toBe("Bramble Olive Oil 64 oz");
    expect(singleMemberMatch.items[0]?.groupFold).toBeUndefined();

    // 7. Filter that leaves 2 of 3 oil members matching (createdAt >= Jan 2 + nameFilter "Olive Oil"):
    // count = 2, leader respects filter + sort
    const twoOfThreeMatch = await list({
      filters: {
        nameFilter: "Olive Oil",
        createdFrom: "2026-01-02",
      },
      foldGroups: true,
      sort: [{ orderBy: "price", direction: "asc" }],
      pagination: { pageIndex: 0, pageSize: 50 },
      includeCount: true,
    });
    expect(twoOfThreeMatch.meta.totalCount).toBe(1);
    expect(twoOfThreeMatch.items[0]?.name).toBe("Bramble Olive Oil 32 oz");
    expect(twoOfThreeMatch.items[0]?.groupFold).toEqual({
      count: 2,
      kind: "sizes",
    });

    // 7b. Brand filter: only Bramble's 3 leaders (oil group, mug group, solo salt)
    const brandFiltered = await list({
      filters: { brandId: [bramble.shortcode] },
      foldGroups: true,
      sort: [{ orderBy: "name", direction: "asc" }],
      pagination: { pageIndex: 0, pageSize: 50 },
      includeCount: true,
    });
    expect(brandFiltered.meta.totalCount).toBe(3);
    expect(brandFiltered.items.map((item) => item.name)).toEqual([
      "Bramble Olive Oil 16 oz",
      "Bramble Sea Salt",
      "Bramble Stoneware Mug Blue",
    ]);

    // 8. Paging with pageSize = 2: zero duplicates, zero gaps, exact total and hasNextPage
    for (const includeMetrics of [true, false]) {
      const collected: string[] = [];
      let pageIndex = 0;
      let hasNextPage = true;
      while (hasNextPage) {
        const page = await productScaffold.read(ctx.db, {
          filters: { foldGroups: true },
          sorts: [{ orderBy: "price", direction: "desc" }],
          pagination: { pageIndex, pageSize: 2 },
          projection: ["id", "name"],
          includeCount: true,
          includeMetrics,
        });
        expect(page.count).toBe(5);
        for (const row of page.data) collected.push(String(row.name));
        hasNextPage = page.hasNextPage;
        pageIndex += 1;
        expect(pageIndex).toBeLessThanOrEqual(4);
      }
      expect(collected).toEqual([
        "Bramble Olive Oil 64 oz",
        "Bramble Stoneware Mug Blue",
        "Trellis Mineral Oil 16 oz",
        "Bramble Sea Salt",
        "Loose Brass Washer",
      ]);
    }

    // 9. Uncounted paging (includeCount: false): accurate hasNextPage without gaps
    const uncountedCollected: string[] = [];
    for (let pageIndex = 0; pageIndex < 4; pageIndex++) {
      const page = await list({
        filters: {},
        foldGroups: true,
        sort: [{ orderBy: "name", direction: "asc" }],
        pagination: { pageIndex, pageSize: 2 },
        includeCount: false,
        includeSummaries: false,
      });
      expect(page.meta.totalCount).toBeUndefined();
      expect(page.meta.hasNextPage).toBe(pageIndex < 2);
      for (const item of page.items) uncountedCollected.push(item.name);
      if (!page.meta.hasNextPage) break;
    }
    expect(uncountedCollected).toEqual([
      "Bramble Olive Oil 16 oz",
      "Bramble Sea Salt",
      "Bramble Stoneware Mug Blue",
      "Loose Brass Washer",
      "Trellis Mineral Oil 16 oz",
    ]);

    // 10. Expanding a folded leader via foldGroupLeaderId returns matching members in active sort order
    const members = await list({
      filters: { createdFrom: "2026-01-02" },
      foldGroupLeaderId: oilMed.shortcode,
      sort: [{ orderBy: "price", direction: "desc" }],
      pagination: { pageIndex: 0, pageSize: 50 },
      includeCount: true,
    });
    expect(members.meta.totalCount).toBe(2);
    expect(members.items.map((item) => item.name)).toEqual([
      "Bramble Olive Oil 64 oz",
      "Bramble Olive Oil 32 oz",
    ]);
    expect(members.items.every((item) => item.groupFold === undefined)).toBe(
      true,
    );
    expect(members.items.map((item) => item.groupDiff)).toEqual([
      "64 oz",
      "32 oz",
    ]);

    // 11. Count-only folded read and out-of-range page still report leader count
    const countOnly = await productScaffold.read(ctx.db, {
      filters: { foldGroups: true },
      sorts: [],
      pagination: { pageIndex: 0, pageSize: 10 },
      readIntent: "count",
      includeCount: true,
    });
    expect(countOnly.count).toBe(5);
    expect(countOnly.data).toHaveLength(0);

    const pastEnd = await productScaffold.read(ctx.db, {
      filters: { foldGroups: true },
      sorts: [{ orderBy: "name", direction: "asc" }],
      pagination: { pageIndex: 10, pageSize: 2 },
      projection: ["id", "name"],
      includeCount: true,
      includeMetrics: false,
    });
    expect(pastEnd.count).toBe(5);
    expect(pastEnd.data).toHaveLength(0);
    expect(pastEnd.hasNextPage).toBe(false);

    // 12. Grouped by brandId turns folding OFF so sections never leak or duplicate rows
    const groupedByBrand = await list({
      filters: {},
      foldGroups: true,
      groupBy: [{ key: "brandId" }],
      sort: [{ orderBy: "name", direction: "asc" }],
      pagination: { pageIndex: 0, pageSize: 50 },
      includeCount: true,
    });
    expect(groupedByBrand.meta.totalCount).toBe(8);
    expect(groupedByBrand.items).toHaveLength(8);
    expect(
      groupedByBrand.items.every((item) => item.groupFold === undefined),
    ).toBe(true);

    // 13. Relation sort (brandId -> Vendor.name) with ties and nulls across pages: zero duplicates or gaps
    for (const direction of ["asc", "desc"] as const) {
      const seen: string[] = [];
      let pageIndex = 0;
      let hasNextPage = true;
      while (hasNextPage) {
        const page = await list({
          filters: {},
          foldGroups: true,
          sort: [{ orderBy: "brandId", direction }],
          pagination: { pageIndex, pageSize: 2 },
          includeCount: true,
        });
        expect(page.meta.totalCount).toBe(5);
        for (const item of page.items) seen.push(item.id);
        hasNextPage = page.meta.hasNextPage;
        pageIndex += 1;
        expect(pageIndex).toBeLessThanOrEqual(4);
      }
      expect(seen).toHaveLength(5);
      expect(new Set(seen).size).toBe(5);
    }

    expect(unbranded.shortcode).toMatch(/^PRD-/);
  });

  it("never folds Generic / Unbranded (systemKey) Products even with stale catalog entries", async () => {
    const generic = await insertWithShortcode(ctx.db, "vendor", {
      name: "Generic",
      systemKey: "synthetic-generic",
    });
    const staleKey = crypto.randomUUID();
    const first = await seedProduct(ctx.db, {
      name: "Generic Parchment Roll 12 in",
      brandId: generic.id,
      size: "12 in",
    });
    const second = await seedProduct(ctx.db, {
      name: "Generic Parchment Roll 18 in",
      brandId: generic.id,
      size: "18 in",
    });
    await putCatalogEntry(ctx.db, first.id, staleKey, {
      size: { value: "12 in", from: "size" },
    });
    await putCatalogEntry(ctx.db, second.id, staleKey, {
      size: { value: "18 in", from: "size" },
    });
    await refreshSearchDocuments(ctx.db, [
      { entityKind: "product", entityId: first.id },
      { entityKind: "product", entityId: second.id },
    ]);

    // 1. Product detail group read returns empty
    const detail = await readProductGroup(ctx.db, first.id);
    expect(detail.title).toBe("Versions");
    expect(detail.differingFacts).toEqual([]);
    expect(detail.members).toEqual([]);

    // 2. Folded list stays flat for system-brand Products
    const folded = await productScaffold.read(ctx.db, {
      filters: { foldGroups: true },
      sorts: [{ orderBy: "name", direction: "asc" }],
      pagination: { pageIndex: 0, pageSize: 50 },
      projection: ["id", "name"],
      includeCount: true,
      includeMetrics: false,
    });
    expect(folded.count).toBe(2);
    expect(folded.data).toHaveLength(2);
    expect(
      folded.data.every(
        (row) => !("groupFold" in row && row.groupFold !== undefined),
      ),
    ).toBe(true);

    // 3. Grouped web search stays flat for system-brand Products
    const search = await findGroupedSearchHits(ctx.db, {
      query: "Generic Parchment Roll",
      limit: 10,
    });
    const productGroups = search.groups.filter(
      (group) =>
        group.kind === "product" || group.primary.entityKind === "product",
    );
    expect(productGroups).toHaveLength(2);
    expect(productGroups.every((g) => g.foldedSiblings === undefined)).toBe(
      true,
    );
  });

  it("reads every group with its versions, leaving out deleted and unbranded Products", async () => {
    const bramble = await insertWithShortcode(ctx.db, "vendor", {
      name: "Bramble & Co",
    });
    const generic = await insertWithShortcode(ctx.db, "vendor", {
      name: "Generic",
      systemKey: "synthetic-generic",
    });
    const mugs = await insertWithShortcode(ctx.db, "productCategory", {
      name: "Mugs",
    });
    const seedGroup = async (
      brandId: VendorId,
      members: { name: string; facts: ProductGroupFacts }[],
    ) => {
      const key = crypto.randomUUID();
      const products = [];
      for (const { name, facts } of members) {
        const seeded = await seedProduct(ctx.db, { name, brandId });
        await putCatalogEntry(ctx.db, seeded.id, key, facts);
        products.push(seeded);
      }
      return products;
    };
    const color = (value: string): ProductGroupFacts => ({
      color: { value, from: "name" },
    });
    await seedGroup(bramble.id, [
      { name: "Bramble Apron Rust", facts: color("Rust") },
      { name: "Bramble Apron", facts: {} },
    ]);
    const [mug] = await seedGroup(bramble.id, [
      { name: "Bramble Mug Blue", facts: color("Blue") },
      { name: "Bramble Mug Slate", facts: color("Slate") },
    ]);
    await getDb(ctx.db)
      .update(product)
      .set({ categoryId: mugs.id })
      .where(eq(product.id, mug!.id));
    const [, goneTray] = await seedGroup(bramble.id, [
      { name: "Bramble Tray Oak", facts: color("Oak") },
      { name: "Bramble Tray Ash", facts: color("Ash") },
    ]);
    await getDb(ctx.db)
      .update(product)
      .set({ deletedAt: new Date() })
      .where(eq(product.id, goneTray!.id));
    await seedGroup(generic.id, [
      { name: "Generic Cup Red", facts: color("Red") },
      { name: "Generic Cup Green", facts: color("Green") },
    ]);

    const { groups } = await readProductVersions(ctx.db);
    expect(
      groups.map(({ title, brand, category, versions }) => ({
        title,
        brand: brand.name,
        category: category?.name ?? null,
        versions: versions.map(({ label, missing }) => ({ label, missing })),
      })),
    ).toEqual([
      {
        title: "Bramble Mug",
        brand: "Bramble & Co",
        category: "Mugs",
        versions: [
          { label: "Blue", missing: [] },
          { label: "Slate", missing: [] },
        ],
      },
      {
        title: "Bramble Apron",
        brand: "Bramble & Co",
        category: null,
        versions: expect.arrayContaining([
          { label: "Rust", missing: [] },
          { label: null, missing: ["Color"] },
        ]),
      },
    ]);
  });

  it("folds and expands a kit that is itself a member of a Product group", async () => {
    const bramble = await insertWithShortcode(ctx.db, "vendor", {
      name: "Bramble & Co",
    });
    const kitGroupKey = crypto.randomUUID();
    const brush = await seedProduct(ctx.db, {
      name: "Bramble Replacement Brush Head",
      brandId: bramble.id,
    });
    const kitSmall = await seedProduct(ctx.db, {
      name: "Bramble Starter Kit 2-Pack",
      brandId: bramble.id,
      price: 25,
      size: "2-Pack",
    });
    const kitLarge = await seedProduct(ctx.db, {
      name: "Bramble Starter Kit 4-Pack",
      brandId: bramble.id,
      price: 45,
      size: "4-Pack",
    });
    await attachProductComponents(
      ctx.db,
      kitSmall.id,
      [{ productId: brush.id, quantity: 2 }],
      ctx.actor,
    );
    await attachProductComponents(
      ctx.db,
      kitLarge.id,
      [{ productId: brush.id, quantity: 4 }],
      ctx.actor,
    );
    await putCatalogEntry(ctx.db, kitSmall.id, kitGroupKey, {
      count: { value: "2-Pack", from: "size" },
    });
    await putCatalogEntry(ctx.db, kitLarge.id, kitGroupKey, {
      count: { value: "4-Pack", from: "size" },
    });

    // Price sorts read the stored price.
    await drainStoredDerived(ctx.db);

    const ops = await listOperations("product");
    const kernelCtx = buildKernelContext(ctx.db);
    const folded = await ops.listFields(
      kernelCtx,
      {
        filters: {},
        foldGroups: true,
        sort: [{ orderBy: "price", direction: "asc" }],
        pagination: { pageIndex: 0, pageSize: 50 },
        includeCount: true,
      },
      ["id", "name", "componentCount"],
    );
    expect(folded.meta.totalCount).toBe(2); // kit group leader + standalone brush
    const leader = folded.items.find(
      (item) => (item as Record<string, unknown>).id === kitSmall.shortcode,
    ) as Record<string, unknown> | undefined;
    expect(leader?.groupFold).toEqual({ count: 2, kind: "sizes" });

    const expanded = await ops.listFields(
      kernelCtx,
      {
        filters: {},
        foldGroupLeaderId: kitSmall.shortcode,
        sort: [{ orderBy: "price", direction: "asc" }],
        pagination: { pageIndex: 0, pageSize: 50 },
        includeCount: true,
      },
      ["id", "name", "componentCount"],
    );
    expect(expanded.items).toHaveLength(2);
    expect(
      expanded.items.map((item) => (item as Record<string, unknown>).groupDiff),
    ).toEqual(["2-Pack", "4-Pack"]);
    expect(
      expanded.items.map((item) => {
        const fields = (item as Record<string, unknown>).fields as Record<
          string,
          Parameters<typeof fieldValueOf>[0] | undefined
        >;
        return fields.componentCount
          ? fieldValueOf(fields.componentCount)
          : undefined;
      }),
    ).toEqual([1, 1]);
  });

  it("folds web search results post-retrieval while keeping flat search unchanged", async () => {
    const bramble = await insertWithShortcode(ctx.db, "vendor", {
      name: "Bramble & Co",
    });
    const oilKey = crypto.randomUUID();

    const oil16 = await seedProduct(ctx.db, {
      name: "Bramble Olive Oil 16 oz",
      brandId: bramble.id,
      size: "16 oz",
    });
    const oil32 = await seedProduct(ctx.db, {
      name: "Bramble Olive Oil 32 oz",
      brandId: bramble.id,
      size: "32 oz",
    });
    const recipe = await insertWithShortcode(ctx.db, "recipe", {
      name: "Bramble Olive Oil Cake",
    });

    await putCatalogEntry(ctx.db, oil16.id, oilKey, {
      amount: { value: "16 oz", from: "size" },
    });
    await putCatalogEntry(ctx.db, oil32.id, oilKey, {
      amount: { value: "32 oz", from: "size" },
    });

    await refreshSearchDocuments(ctx.db, [
      { entityKind: "product", entityId: oil16.id },
      { entityKind: "product", entityId: oil32.id },
      { entityKind: "recipe", entityId: recipe.id },
    ]);

    // Flat search stays unchanged: both sizes appear separately
    const flatHits = await findSearchHits(ctx.db, {
      query: "Bramble Olive Oil",
      limit: 10,
    });
    const flatProductIds = flatHits
      .filter((hit) => hit.entityKind === "product")
      .map((hit) => hit.id);
    expect(flatProductIds).toHaveLength(2);

    // Web grouped search collapses the lower-ranked sibling under the leader
    const grouped = await findGroupedSearchHits(ctx.db, {
      query: "Bramble Olive Oil",
      limit: 10,
    });
    const productResults = grouped.groups.filter(
      (group) =>
        group.kind === "product" || group.primary.entityKind === "product",
    );
    expect(productResults).toHaveLength(1);
    expect(productResults[0]?.foldedKind).toBe("sizes");
    expect(productResults[0]?.foldedSiblings).toHaveLength(1);
    expect(
      [
        productResults[0]?.primary.id ?? "",
        productResults[0]?.foldedSiblings?.[0]?.primary.id ?? "",
      ].sort((a, b) => a.localeCompare(b)),
    ).toEqual(
      [oil16.shortcode, oil32.shortcode].sort((a, b) => a.localeCompare(b)),
    );

    // Scoped to product entityKind: also collapses siblings
    const scoped = await findGroupedSearchHits(ctx.db, {
      query: "Bramble Olive Oil",
      entityKinds: ["product"],
      limit: 10,
    });
    expect(scoped.groups).toHaveLength(1);
    expect(scoped.groups[0]?.foldedKind).toBe("sizes");
    expect(scoped.groups[0]?.foldedSiblings).toHaveLength(1);
  });

  it("preserves foldGroups and foldGroupLeaderId on full-envelope entity.list (no fields)", async () => {
    const bramble = await insertWithShortcode(ctx.db, "vendor", {
      name: "Bramble & Co",
    });
    const groupKey = crypto.randomUUID();
    const small = await seedProduct(ctx.db, {
      name: "Bramble Tea 8 oz",
      brandId: bramble.id,
      price: 6,
      size: "8 oz",
    });
    const large = await seedProduct(ctx.db, {
      name: "Bramble Tea 16 oz",
      brandId: bramble.id,
      price: 11,
      size: "16 oz",
    });
    await putCatalogEntry(ctx.db, small.id, groupKey, {
      amount: { value: "8 oz", from: "size" },
    });
    await putCatalogEntry(ctx.db, large.id, groupKey, {
      amount: { value: "16 oz", from: "size" },
    });

    const { listOutput } = await loadEntityListSchemas("product");
    const apiContext = requireActor(
      createTestRequestContext(ctx.db, {
        auth: { userId: testUserId("test-user-id") },
      }),
    );
    const { handleOperationRequest } = createOperationDispatch({
      authenticate: async () =>
        systemPrincipal(apiContext, { channel: "cli", credential: "api-key" }),
    });
    const listFull = async (input: Record<string, unknown>) => {
      const response = await handleOperationRequest(
        new Request("https://cubby.example/api/operations/entity.list", {
          method: "POST",
          body: JSON.stringify({
            operation: "entity.list",
            input: { entity: "product", ...input },
          }),
          headers: {
            "content-type": "application/json",
            origin: "https://cubby.example",
          },
        }),
      );
      const { data } = z
        .object({ data: z.unknown() })
        .parse(await response.json());
      return foldedPageSchema.parse(listOutput.parse(data));
    };

    const folded = await listFull({
      filters: {},
      foldGroups: true,
      sort: [{ orderBy: "name", direction: "asc" }],
      pagination: { pageIndex: 0, pageSize: 20 },
      includeCount: true,
    });
    expect(folded.meta.totalCount).toBe(1);
    expect(folded.items).toHaveLength(1);
    expect(folded.items[0]?.groupFold).toEqual({ count: 2, kind: "sizes" });

    const leaderId = folded.items[0]!.id;
    const members = await listFull({
      filters: {},
      foldGroupLeaderId: leaderId,
      sort: [{ orderBy: "name", direction: "asc" }],
      pagination: { pageIndex: 0, pageSize: 20 },
    });
    expect(members.items).toHaveLength(2);
    expect(
      members.items
        .map((item) => item.groupDiff)
        .sort((a, b) => (a ?? "").localeCompare(b ?? "")),
    ).toEqual(["16 oz", "8 oz"]);
  });
});
