import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { nullableWholeCentToMinor } from "@cubby/schemas/values/money";
import { and, desc, eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { createProject } from "~/domains/project/server/repo/crud";
import { purchaseScaffold } from "~/domains/purchase/server/repo/purchase";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { withDatabaseOperationMetrics } from "~/server/db/db-observability";
import { getDb } from "~/server/db/helpers/core";
import { auditLog, product as productTable } from "~/server/db/schema";
import { executeEntity } from "~/server/entity-kernel/execute";
import { listOperations } from "~/server/entity-kernel/list-operations";
import { setDataException } from "~/server/generic/data-quality/repo/exceptions";
import {
  loadDataQualities,
  loadPageDataQualities,
} from "~/server/generic/data-quality/repo/hydrate";
import { getDetailActivity } from "~/server/generic/entity-detail/repo/detail-data";
import {
  getEntityGraph,
  readEntityGraph,
} from "~/server/generic/entity-graph/repo/entity-graph";
import { withGraphPreviews } from "~/server/generic/entity-graph/service/graph-preview";
import { drainStoredDerived } from "~/server/testing/background-queue";
import { logTestDatabaseQueries } from "~/server/testing/log-database-queries";
import {
  createImageFixture,
  createInventoryFixture,
  createLocationFixture,
  createProductIdentityFixture,
  insertEntityAttachments,
  makeLocationInput,
  makeProductInput,
} from "~/server/testing/repo.fixtures";

import { buildKernelContext } from "./reference-universe.fixtures";

const measureSql = async <T>(fn: () => Promise<T>) => {
  let queryCount = 0;
  const value = await withDatabaseOperationMetrics(async (metrics) => {
    const res = await fn();
    queryCount = metrics.queryCount;
    return res;
  });
  return { value, queryCount };
};

describe("bounded SQL plans: round-trip budgets and output parity", () => {
  const ctx = withTestDb();

  it("collapses facetCounts to one UNION ALL statement with exact parity to single countBy", async () => {
    const db = ctx.db;
    const vendorA = await insertWithShortcode(db, "vendor", {
      name: "Synthetic Facet Vendor A",
    });
    const vendorB = await insertWithShortcode(db, "vendor", {
      name: "Synthetic Facet Vendor B",
    });
    await createProductIdentityFixture(
      db,
      makeProductInput({
        name: "Synthetic Facet Consumable",
        kind: "consumable",
        brandId: parseShortcodeFor("vendor", vendorA.shortcode),
        stockTracked: true,
      }),
      ctx.actor,
    );
    await createProductIdentityFixture(
      db,
      makeProductInput({
        name: "Synthetic Facet Durable",
        kind: "durable",
        brandId: parseShortcodeFor("vendor", vendorB.shortcode),
        stockTracked: false,
      }),
      ctx.actor,
    );
    await insertWithShortcode(db, "purchase", {
      vendorId: vendorA.id,
      date: "2026-05-01",
      statedTotal: nullableWholeCentToMinor(25),
    });
    await insertWithShortcode(db, "purchase", {
      vendorId: vendorB.id,
      date: "2026-05-15",
      statedTotal: null,
    });
    await drainStoredDerived(db);

    const context = buildKernelContext(db);
    const productList = await listOperations("product");
    const purchaseList = await listOperations("purchase");

    const productFacetIds = ["brandId", "kind", "stockTracked"];
    const purchaseFacetIds = ["vendorId", "date", "statedTotal"];

    // Warm up caches.
    await productList.facets(context, {
      filters: {},
      facetIds: productFacetIds,
    });
    await purchaseList.facets(context, {
      filters: {},
      facetIds: purchaseFacetIds,
    });

    // Unfiltered multi-facet query runs in 1 SQL statement.
    const productAll = await measureSql(() =>
      productList.facets(context, {
        filters: {},
        facetIds: productFacetIds,
      }),
    );
    expect(productAll.queryCount).toBe(1);
    expect(productAll.value.facets).toHaveLength(3);

    // Filtered with self-filter exclusion (kind = ["consumable"]):
    // `kind` facet still reports BOTH consumable and durable, while `brandId`
    // and `stockTracked` reflect only consumable rows — all in 1 SQL statement!
    const filteredProduct = await measureSql(() =>
      productList.facets(context, {
        filters: { kind: ["consumable"] },
        facetIds: productFacetIds,
      }),
    );
    expect(filteredProduct.queryCount).toBe(1);
    const kindFacet = filteredProduct.value.facets.find((f) => f.id === "kind");
    const brandFacet = filteredProduct.value.facets.find(
      (f) => f.id === "brandId",
    );
    expect(kindFacet).toMatchObject({
      id: "kind",
      kind: "values",
      options: expect.arrayContaining([
        { value: "consumable", count: 1 },
        { value: "durable", count: 1 },
      ]),
    });
    expect(brandFacet).toMatchObject({
      id: "brandId",
      kind: "values",
      options: [{ value: vendorA.shortcode, count: 1 }],
    });

    // Purchase facets (mix of reference, date range, and presence) run in 1 SQL
    // statement and match individual `countBy` calls identically.
    const purchaseAll = await measureSql(() =>
      purchaseList.facets(context, {
        filters: {},
        facetIds: purchaseFacetIds,
      }),
    );
    expect(purchaseAll.queryCount).toBe(1);
    const expectedPurchaseFacets = (
      await Promise.all(
        purchaseFacetIds.map((id) => purchaseScaffold.countBy(db, {}, id)),
      )
    ).filter((facet) => facet !== null);
    const normalizeFacet = (facet: (typeof purchaseAll.value.facets)[number]) =>
      facet.kind === "values"
        ? {
            ...facet,
            options: [...facet.options].sort((a, b) =>
              a.value.localeCompare(b.value),
            ),
          }
        : facet;
    expect(purchaseAll.value.facets.map(normalizeFacet)).toEqual(
      expectedPurchaseFacets.map(normalizeFacet),
    );
    expect(purchaseAll.value.facets.find((f) => f.id === "date")).toMatchObject(
      {
        id: "date",
        kind: "range",
        min: "2026-05-01",
        max: "2026-05-15",
      },
    );
  });

  it("collapses loadPageDataQualities to one SQL statement for both plain and related entities", async () => {
    const db = ctx.db;
    const vendor = await insertWithShortcode(db, "vendor", {
      name: "Synthetic Quality Vendor",
    });
    const product = await createProductIdentityFixture(
      db,
      makeProductInput({ name: "Synthetic Quality Product" }),
      ctx.actor,
    );
    const purchase = await insertWithShortcode(db, "purchase", {
      vendorId: vendor.id,
      date: "2026-05-10",
      statedTotal: nullableWholeCentToMinor(19.99),
    });
    await insertWithShortcode(db, "expense", {
      purchaseId: purchase.id,
      productId: product.entityId,
      name: "Synthetic Quality Expense",
      date: "2026-05-10",
      cost: null,
      costType: "materials",
      lineKind: "principal",
      future: false,
    });
    await setDataException(
      db,
      {
        entityId: purchase.shortcode,
        check: "settlement_reference",
        reason: "not_applicable",
        note: "Synthetic credit",
      },
      ctx.actor,
    );
    await drainStoredDerived(db);

    const purchasePage = await measureSql(() =>
      loadPageDataQualities(db, "purchase", [purchase.id]),
    );
    // Baseline was 5 SQL (3 sequential waves: pairs -> exceptions -> owner + product + expense).
    expect(purchasePage.queryCount).toBe(1);

    const productPage = await measureSql(() =>
      loadPageDataQualities(db, "product", [product.entityId]),
    );
    // Baseline was 2 SQL (snapshots + exceptions).
    expect(productPage.queryCount).toBe(1);

    // Exact parity against live evaluation on the clean drained snapshots.
    const livePurchase = (
      await loadDataQualities(db, "purchase", [purchase.id], "live")
    ).get(purchase.id);
    const storedPurchase = purchasePage.value.get(purchase.id);
    expect(storedPurchase).toBeDefined();
    expect(storedPurchase!.score).toBe(livePurchase!.score);
    expect(storedPurchase!.gaps).toEqual(livePurchase!.gaps);
    expect(storedPurchase!.exceptions).toEqual(livePurchase!.exceptions);
    expect(
      storedPurchase!.relatedGaps.some((gap) => gap.check === "expense_cost"),
    ).toBe(true);

    const liveProduct = (
      await loadDataQualities(db, "product", [product.entityId], "live")
    ).get(product.entityId);
    expect(productPage.value.get(product.entityId)).toEqual(liveProduct);
  });

  it("embeds list count in one SQL statement and collapses multi-root entity.graph queries", async () => {
    const db = ctx.db;
    const vendor = await insertWithShortcode(db, "vendor", {
      name: "Synthetic Graph Vendor",
    });
    const location = await createLocationFixture(
      db,
      makeLocationInput({ name: "Synthetic Graph Shelf" }),
      ctx.actor,
    );
    const product = await createProductIdentityFixture(
      db,
      makeProductInput({
        name: "Synthetic Graph Product",
        brandId: parseShortcodeFor("vendor", vendor.shortcode),
      }),
      ctx.actor,
    );
    const purchase = await insertWithShortcode(db, "purchase", {
      vendorId: vendor.id,
      date: "2026-05-10",
      statedTotal: nullableWholeCentToMinor(30),
    });
    await insertWithShortcode(db, "expense", {
      purchaseId: purchase.id,
      productId: product.entityId,
      name: "Synthetic Graph Expense",
      date: "2026-05-10",
      cost: nullableWholeCentToMinor(30),
      costType: "materials",
      lineKind: "principal",
      future: false,
    });
    const image = await createImageFixture(db, "graph-wave3a", {
      key: "synthetic/graph-wave3a.jpg",
      filename: "graph-wave3a.jpg",
      contentType: "image/jpeg",
    });
    await insertEntityAttachments(db, [
      { entityId: product.entityId, imageId: image.id, sortOrder: 0 },
      { entityId: purchase.id, imageId: image.id, sortOrder: 0 },
    ]);
    await createInventoryFixture(
      db,
      {
        productId: product.id,
        locationId: location.id,
        amount: { value: 3, unit: "each" },
      },
      ctx.actor,
    );
    await drainStoredDerived(db);

    const { loggedDb, executedSql } = logTestDatabaseQueries(db);
    const context = buildKernelContext(loggedDb);
    const vendorList = await listOperations("vendor");

    // 1. Selected list read with includeCount: true executes in 1 SQL (no separate countWhere).
    const countedVendors = await measureSql(() =>
      vendorList.listFields(
        context,
        {
          filters: { ids: [vendor.shortcode] },
          includeCount: true,
          pagination: { pageIndex: 0, pageSize: 10 },
        },
        ["id", "name"],
      ),
    );
    expect(countedVendors.queryCount).toBe(1);
    expect(countedVendors.value.meta.totalCount).toBe(1);
    expect(countedVendors.value.meta.hasNextPage).toBe(false);
    expect(countedVendors.value.items.map((row) => row.id)).toEqual([
      vendor.shortcode,
    ]);

    // Out-of-range page still returns exact totalCount via fallback.
    const pastEnd = await vendorList.listFields(
      context,
      {
        filters: { ids: [vendor.shortcode] },
        includeCount: true,
        pagination: { pageIndex: 2, pageSize: 10 },
      },
      ["id", "name"],
    );
    expect(pastEnd.items).toEqual([]);
    expect(pastEnd.meta.totalCount).toBe(1);
    expect(pastEnd.meta.hasNextPage).toBe(false);

    // 2. Multi-root entity.graph across 4 entity kinds collapses from 4 SQL -> 1 SQL!
    const multiRoots = [
      { entityKind: "product" as const, entityId: product.id },
      { entityKind: "purchase" as const, entityId: purchase.shortcode },
      { entityKind: "vendor" as const, entityId: vendor.shortcode },
      { entityKind: "location" as const, entityId: location.id },
    ];
    const multiCounts = await measureSql(() =>
      readEntityGraph(
        db,
        { roots: multiRoots, limit: 0 },
        { includeImages: false },
      ),
    );
    expect(multiCounts.queryCount).toBe(1);

    const multiFull = await measureSql(() =>
      readEntityGraph(
        db,
        { roots: multiRoots, limit: 10 },
        { includeImages: false },
      ),
    );
    expect(multiFull.queryCount).toBe(1);

    // Exact parity against per-kind single-root reads.
    const singleResults = await Promise.all(
      multiRoots.map((root) =>
        readEntityGraph(
          db,
          { roots: [root], limit: 10 },
          { includeImages: false },
        ),
      ),
    );
    const expectedBranchTotals = new Map(
      singleResults.flatMap((res) =>
        res.branches.map((b) => [
          `${b.root.entityKind}:${b.root.entityId}:${b.relationshipKey}`,
          b.totalCount,
        ]),
      ),
    );
    const actualBranchTotals = new Map(
      multiFull.value.branches.map((b) => [
        `${b.root.entityKind}:${b.root.entityId}:${b.relationshipKey}`,
        b.totalCount,
      ]),
    );
    expect(actualBranchTotals).toEqual(expectedBranchTotals);

    // 3. `withGraphPreviews` + `getEntityGraph` emits zero separate `select count(*)` queries.
    executedSql.length = 0;
    const graphWithPreviews = await measureSql(async () =>
      withGraphPreviews(
        context,
        await getEntityGraph(loggedDb, {
          roots: [{ entityKind: "product", entityId: product.id }],
        }),
      ),
    );
    expect(graphWithPreviews.queryCount).toBeLessThanOrEqual(24);
    expect(
      executedSql.filter((text) =>
        /^\s*select count\(\*\)::int from/i.test(text),
      ),
    ).toHaveLength(0);

    // 4. `getDetailActivity` preserves exact activity items in 1-2 SQL statements.
    const activity = await measureSql(() =>
      getDetailActivity(db, {
        source: { entityKind: "product", entityId: product.id },
        limit: 10,
      }),
    );
    expect(activity.queryCount).toBeLessThanOrEqual(2);
    expect(activity.value.items.length).toBeGreaterThan(0);
  });

  it("cuts redundant round trips in entity.update while preserving AuditLog, updatedAt, and receipts", async () => {
    const db = ctx.db;
    const q = getDb(db);
    const vendor = await insertWithShortcode(db, "vendor", {
      name: "Synthetic Update Vendor",
    });
    const product = await createProductIdentityFixture(
      db,
      makeProductInput({
        name: "Synthetic Update Product",
        notes: "Before note",
      }),
      ctx.actor,
    );
    const purchase = await insertWithShortcode(db, "purchase", {
      vendorId: vendor.id,
      date: "2026-05-10",
      notes: "Before purchase note",
    });
    const project = await createProject(
      db,
      { name: "Synthetic Update Project", notes: "Before project note" },
      ctx.actor,
    );

    const context = buildKernelContext(db);

    // Warm up lazy caches.
    const [beforeProductRow] = await q
      .select({ updatedAt: productTable.updatedAt })
      .from(productTable)
      .where(eq(productTable.id, product.entityId));

    // 1. Product scalar column update uses audited column fast path (<= 8 SQL vs 14 baseline).
    const productUpdate = await measureSql(() =>
      executeEntity(context, {
        action: "update",
        entity: "product",
        id: product.id,
        data: { notes: "After note" },
      }),
    );
    expect(productUpdate.queryCount).toBeLessThanOrEqual(8);
    expect(productUpdate.value).toMatchObject({
      action: "update",
      entity: "product",
      item: { id: product.id, notes: "After note" },
      appliedFields: ["notes"],
      sideEffects: { derivedRefresh: { mode: "background" } },
    });
    const [afterProductRow] = await q
      .select({
        notes: productTable.notes,
        updatedAt: productTable.updatedAt,
      })
      .from(productTable)
      .where(eq(productTable.id, product.entityId));
    expect(afterProductRow?.notes).toBe("After note");
    expect(afterProductRow!.updatedAt.getTime()).toBeGreaterThanOrEqual(
      beforeProductRow!.updatedAt.getTime(),
    );
    const [productAudit] = await q
      .select()
      .from(auditLog)
      .where(
        and(
          eq(auditLog.entityKind, "product"),
          eq(auditLog.entityId, product.entityId),
          eq(auditLog.action, "update"),
        ),
      )
      .orderBy(desc(auditLog.createdAt))
      .limit(1);
    expect(productAudit?.changes).toEqual({
      notes: { from: "Before note", to: "After note" },
    });

    // 2. createEntityCrud entity (`project`) automatically enables `returnsBeforeColumns`,
    // eliminating redundant pre-read shortcode + savedFields queries.
    const projectUpdate = await measureSql(() =>
      executeEntity(context, {
        action: "update",
        entity: "project",
        id: project.output.id,
        data: { notes: "After project note" },
      }),
    );
    expect(projectUpdate.queryCount).toBeLessThanOrEqual(9);
    expect(projectUpdate.value).toMatchObject({
      action: "update",
      entity: "project",
      item: { id: project.output.id, notes: "After project note" },
      appliedFields: ["notes"],
      sideEffects: { derivedRefresh: { mode: "background" } },
    });
    const [projectAudit] = await q
      .select()
      .from(auditLog)
      .where(
        and(
          eq(auditLog.entityKind, "project"),
          eq(auditLog.entityId, project.entityId),
          eq(auditLog.action, "update"),
        ),
      )
      .orderBy(desc(auditLog.createdAt))
      .limit(1);
    expect(projectAudit?.changes).toEqual({
      notes: { from: "Before project note", to: "After project note" },
    });

    // 3. Purchase scalar update remains within tight SQL budget (<= 8 SQL).
    const purchaseUpdate = await measureSql(() =>
      executeEntity(context, {
        action: "update",
        entity: "purchase",
        id: purchase.shortcode,
        data: { notes: "After purchase note" },
      }),
    );
    expect(purchaseUpdate.queryCount).toBeLessThanOrEqual(8);
    expect(purchaseUpdate.value).toMatchObject({
      action: "update",
      entity: "purchase",
      item: { id: purchase.shortcode, notes: "After purchase note" },
      appliedFields: ["notes"],
      sideEffects: { derivedRefresh: { mode: "background" } },
    });
  });
});
