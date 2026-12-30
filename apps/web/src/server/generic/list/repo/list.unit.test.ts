import { entitySchema } from "@cubby/schemas/entity";
import { and, getTableColumns, isNotNull, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { describe, expect, it, vi } from "vite-plus/test";
import { z } from "zod";

import { productRepositoryReadSchema } from "~/entity/generated/entity-schema-bindings.product.gen";
import { productCategoryRepositoryReadSchema } from "~/entity/generated/entity-schema-bindings.productCategory.gen";
import { taskRepositoryReadSchema } from "~/entity/generated/entity-schema-bindings.task.gen";
import { vendorRepositoryReadSchema } from "~/entity/generated/entity-schema-bindings.vendor.gen";
import type { Database } from "~/server/db";
import { createDatabase } from "~/server/db/database-runtime";
import { product, productCategory, task, vendor } from "~/server/db/schema";
import { loadKernelScaffoldLookup } from "~/server/entity-kernel/scaffold-loader";
import { SEARCH_KEYWORDS } from "~/server/generated/search-keywords.gen";
import { renderWhereSql } from "~/server/testing/mock-db";

import { ListContext } from "./field-compiler";
import { listScaffold, type NestedListScaffold } from "./list";

describe("listScaffold", () => {
  const nestedContext = vi.fn(async () => ListContext.empty);
  const projects: NestedListScaffold<"project"> = {
    entity: "project",
    context: nestedContext,
    hasResultFilters: () => false,
    matchingIds: () =>
      sql`(SELECT "Project"."id" FROM "Project" WHERE "Project"."name" = 'Stub scope')`,
  };
  const scaffold = listScaffold("task", task, {
    readSchema: taskRepositoryReadSchema,
    derived: {
      effectiveTrade: sql`NULL`,
      effectiveDueDate: sql`NULL`,
      completion: sql`NULL`,
      topLevel: sql`true`,
    },
    scopes: { projectScope: () => projects },
  });

  // Plan §10: a related scope runs the target list's prepares, so a list
  // that does not set the scope must never load them.
  it("prepares a related scope's list only when the request sets it", async () => {
    // SAFETY: no stubbed field prepares, so the database is never read.
    const db = {} as never;
    nestedContext.mockClear();
    await scaffold.context(db, {
      filters: { status: "done" },
      projection: ["id"],
    });
    expect(nestedContext).not.toHaveBeenCalled();
    await scaffold.context(db, {
      filters: { projectScope: { kind: ["garden"] } },
      projection: ["id"],
    });
    expect(nestedContext).toHaveBeenCalledExactlyOnceWith(db, {
      filters: { kind: ["garden"] },
      readIntent: "count",
    });
  });

  it("matches a related scope through its declared path", () => {
    const rendered = renderWhereSql(
      scaffold.where({ projectScope: { kind: ["garden"] } }),
    );
    expect(rendered).toContain("EXISTS");
    expect(rendered).toContain(`"Project"."name" = 'Stub scope'`);
    expect(renderWhereSql(scaffold.where({}))).not.toContain("Stub scope");
  });

  describe("where", () => {
    it("applies a declared stored predicate (task.status)", () => {
      expect(renderWhereSql(scaffold.where({ status: "done" }))).toContain(
        '"status"',
      );
    });

    it("intersects the uncapped SearchDocument eligibility predicate with the scoped list", () => {
      const sql = renderWhereSql(
        and(
          scaffold.where({ searchQuery: "short task" }),
          isNotNull(task.name),
        ),
      );
      expect(sql).toContain('"SearchDocument"');
      expect(sql).toContain('"entityKind"');
      expect(sql).toContain('"name"');
      // Counts and later offset pages must see every lexical hit, unlike the
      // intentionally capped global-command candidate query. The one LIMIT only
      // decides whether few enough rows matched to admit typos.
      expect(sql?.match(/LIMIT/gu)).toHaveLength(1);
      expect(sql).toContain("SELECT 1 FROM direct LIMIT");
    });
  });

  describe("orderBy", () => {
    it("falls back to the id tie-breaker with no sorts requested", () => {
      const clauses = scaffold.orderBy([]);
      expect(renderWhereSql(clauses.at(-1))).toContain('"id"');
    });

    it("orders by a field from the generated sort roster", () => {
      const clauses = scaffold.orderBy([{ orderBy: "name", direction: "asc" }]);
      expect(clauses.some((c) => renderWhereSql(c)?.includes('"name"'))).toBe(
        true,
      );
    });

    it("uses relevance, source edit time, and shortcode only when search has no explicit sort", () => {
      const clauses = scaffold.orderBy([], undefined, {
        searchQuery: "short task",
      });
      expect(renderWhereSql(clauses[0])).toContain('"SearchDocument"');
      expect(renderWhereSql(clauses[1])).toContain('"updatedAt"');
      expect(renderWhereSql(clauses[2])).toContain('"shortcode"');
    });

    it("keeps an explicit sort authoritative and uses shortcode before the private id", () => {
      const clauses = scaffold.orderBy(
        [{ orderBy: "name", direction: "asc" }],
        undefined,
        { searchQuery: "short task" },
      );
      expect(renderWhereSql(clauses[0])).toContain('"name"');
      expect(clauses.map(renderWhereSql).join(" ")).not.toContain(
        '"SearchDocument"',
      );
      expect(renderWhereSql(clauses.at(-2))).toContain('"shortcode"');
      expect(renderWhereSql(clauses.at(-1))).toContain('"id"');
    });
  });

  describe("page", () => {
    it("converts pageIndex/pageSize into take/skip", () => {
      expect(scaffold.page({ pageIndex: 2, pageSize: 25 })).toEqual({
        take: 25,
        skip: 50,
      });
    });
  });

  describe("readColumns pruning, grouped reads, and parallelization", () => {
    const syntheticProductReadSchema = {
      ...productRepositoryReadSchema,
      schema: productRepositoryReadSchema.schema.pick({
        id: true,
        name: true,
        machinery: true,
        brandName: true,
        classificationEvidence: true,
      }),
      listKeys: new Set(["id", "name", "machinery", "brandName"]),
      listEnvelopeKeys: [],
      omittable: new Set<string>(),
    };
    const syntheticTaskReadSchema = {
      ...taskRepositoryReadSchema,
      schema: taskRepositoryReadSchema.schema.pick({
        id: true,
        name: true,
        status: true,
        projectName: true,
      }),
      listKeys: new Set(["id", "name", "status", "projectName"]),
      listEnvelopeKeys: [],
      omittable: new Set<string>(),
    };

    function createDispatchDb(
      handler: (
        sqlText: string,
        values: unknown[],
        rowMode?: string,
      ) => Promise<unknown[]> | unknown[],
    ): { db: Database; queries: Array<{ text: string; values: unknown[] }> } {
      const queries: Array<{ text: string; values: unknown[] }> = [];
      const fakePool = {
        query: async (config: {
          text: string;
          values?: unknown[];
          rowMode?: string;
        }) => {
          queries.push({ text: config.text, values: config.values ?? [] });
          const rows = await handler(
            config.text,
            config.values ?? [],
            config.rowMode,
          );
          return { rows, rowCount: rows.length };
        },
      };
      const client = drizzle({ client: fakePool as never });
      const db = createDatabase(() => ({
        client,
        withConnection: (fn) => fn(client),
      }));
      return { db, queries };
    }

    it("prunes unrequested detail read-schema columns and helper columns when no row-reading binding is admitted", async () => {
      const productReadScaffold = listScaffold("product", product, {
        // SAFETY: this projection-only fixture never sorts, filters or loads a product relation.
        ...({ derived: {}, rows: {} } as Pick<
          Parameters<typeof listScaffold<"product", typeof product>>[2],
          "derived" | "rows"
        >),
        readSchema: syntheticProductReadSchema,
        read: {
          columns: {
            classificationEvidence: sql<string>`'SYNTHETIC_CLASSIFICATION_MARKER'`,
            categorySummary: sql<string>`'SYNTHETIC_HELPER_MARKER'`,
          },
          bindings: (bind) => [
            bind(z.object({ brandName: z.string().nullable() }), () => ({
              brandName: "Synthetic Brand",
            })),
          ],
        },
      });

      // 1. No row-reading bindings (only physical + synthetic machinery): skips BOTH helper and detail read-schema columns.
      const first = createDispatchDb(() => []);
      await productReadScaffold.read(first.db, {
        filters: {},
        sorts: [],
        pagination: { pageIndex: 0, pageSize: 10 },
        includeCount: false,
        includeMetrics: false,
        projection: ["name", "machinery"],
      });
      expect(first.queries).toHaveLength(1);
      expect(first.queries[0]!.text).not.toContain(
        "SYNTHETIC_CLASSIFICATION_MARKER",
      );
      expect(first.queries[0]!.text).not.toContain("SYNTHETIC_HELPER_MARKER");

      // 2. Row-reading binding admitted (`brandName`): keeps helper column, still skips unrequested `classificationEvidence`!
      const second = createDispatchDb(() => []);
      await productReadScaffold.read(second.db, {
        filters: {},
        sorts: [],
        pagination: { pageIndex: 0, pageSize: 10 },
        includeCount: false,
        includeMetrics: false,
        projection: ["name", "brandName"],
      });
      expect(second.queries).toHaveLength(1);
      expect(second.queries[0]!.text).toContain("SYNTHETIC_HELPER_MARKER");
      expect(second.queries[0]!.text).not.toContain(
        "SYNTHETIC_CLASSIFICATION_MARKER",
      );

      // 3. Explicitly requesting `classificationEvidence` selects it.
      const third = createDispatchDb(() => []);
      await productReadScaffold.read(third.db, {
        filters: {},
        sorts: [],
        pagination: { pageIndex: 0, pageSize: 10 },
        includeCount: false,
        includeMetrics: false,
        projection: ["name", "classificationEvidence"],
      });
      expect(third.queries).toHaveLength(1);
      expect(third.queries[0]!.text).toContain(
        "SYNTHETIC_CLASSIFICATION_MARKER",
      );
    });

    it("does not re-evaluate list filter predicates in the second-stage grouped row fetch", async () => {
      const taskReadScaffold = listScaffold("task", task, {
        derived: {
          effectiveTrade: sql`NULL`,
          effectiveDueDate: sql`NULL`,
          completion: sql`NULL`,
          topLevel: sql`true`,
        },
        scopes: { projectScope: () => projects },
        readSchema: syntheticTaskReadSchema,
        read: {
          bindings: (bind) => [
            bind(z.object({ projectName: z.string().nullable() }), () => ({
              projectName: null,
            })),
          ],
        },
      });
      const { db, queries } = createDispatchDb((sqlText) => {
        if (sqlText.includes("grouped_query")) {
          return [
            [
              {
                ids: ["uuid-1"],
                count: 1,
                membershipCount: 1,
                memberships: [{ id: "TSK-4K7M", path: ["todo"] }],
                groups: [],
                margins: [],
                metrics: {},
              },
            ],
          ];
        }
        return [["uuid-1", "TSK-4K7M", "Task A"]];
      });

      await taskReadScaffold.read(db, {
        filters: { status: "todo", groupBy: [{ key: "status" }] },
        sorts: [],
        pagination: { pageIndex: 0, pageSize: 10 },
        includeCount: true,
        projection: ["name"],
      });

      expect(queries).toHaveLength(2);
      // First query is grouped_query with status filter; second query fetches rows by id + notDeleted only.
      expect(queries[0]!.text).toContain("grouped_query");
      expect(queries[0]!.text).toContain('"status"');
      expect(queries[1]!.text).not.toContain('"status"');
      expect(queries[1]!.text).toContain('"id" in (');
    });

    it("starts nested tree childCounts in parallel with hydration when raw rows carry shortcode", async () => {
      const syntheticCategoryReadSchema = {
        ...productCategoryRepositoryReadSchema,
        schema: productCategoryRepositoryReadSchema.schema.pick({
          id: true,
          name: true,
          parentName: true,
        }),
        listKeys: new Set(["id", "name", "parentName"]),
        listEnvelopeKeys: [],
        omittable: new Set<string>(),
      };
      const events: string[] = [];
      const hydrateGate = Promise.withResolvers<void>();
      const nestedScaffold = listScaffold("productCategory", productCategory, {
        derived: { needsClassification: sql`false` },
        readSchema: syntheticCategoryReadSchema,
        read: {
          bindings: (bind) => {
            const batch = bind.batch(async () => {
              events.push("hydrate-start");
              await hydrateGate.promise;
              events.push("hydrate-end");
              return new Map();
            });
            return [
              batch.fields(
                z.object({ parentName: z.string().nullable() }),
                () => ({
                  parentName: null,
                }),
              ),
            ];
          },
        },
      });
      const makeCategoryTableRow = (
        id: string,
        shortcode: string,
        name: string,
      ) =>
        Object.keys(getTableColumns(productCategory)).map((column) => {
          if (column === "id") return id;
          if (column === "shortcode") return shortcode;
          if (column === "name") return name;
          if (column === "createdAt" || column === "updatedAt")
            return "2026-01-01 00:00:00+00";
          return null;
        });
      const { db } = createDispatchDb((sqlText) => {
        if (sqlText.includes("group by")) {
          events.push("child-counts-query");
          return [["CAT-4K7M", 4]];
        }
        return [
          makeCategoryTableRow("uuid-1", "CAT-4K7M", "Synthetic Category"),
        ];
      });

      const pending = nestedScaffold.read(db, {
        filters: { nesting: { scope: "roots" } },
        sorts: [],
        pagination: { pageIndex: 0, pageSize: 10 },
        includeCount: false,
        projection: ["parentName"],
      });

      await vi.waitFor(() => {
        expect(events).toContain("child-counts-query");
        expect(events).toContain("hydrate-start");
      });
      expect(events).not.toContain("hydrate-end");
      hydrateGate.resolve();
      const page = await pending;
      expect(page.data).toEqual([
        { id: "CAT-4K7M", parentName: null, childCount: 4 },
      ]);
    });

    it("skips totalSummary unless includeTotals is true and uses set-based rollup joins when requested", async () => {
      const syntheticVendorReadSchema = {
        ...vendorRepositoryReadSchema,
        schema: vendorRepositoryReadSchema.schema.pick({
          id: true,
          name: true,
        }),
        listKeys: new Set(["id", "name"]),
        listEnvelopeKeys: [],
        omittable: new Set<string>(),
      };
      const vendorReadScaffold = listScaffold("vendor", vendor, {
        derived: {
          role: sql`NULL`,
          brandCategoryCount: sql`0`,
          purchasedBrandProductCount: sql`0`,
          brandSpend: sql`0`,
          documentedPurchaseCount: sql`0`,
          missingItemizationCount: sql`0`,
          latestPurchaseDate: sql`NULL`,
          mailSearch: sql`NULL`,
          needsClassification: sql`false`,
          hasLogo: sql`false`,
        },
        readSchema: syntheticVendorReadSchema,
      });

      const defaultRead = createDispatchDb(() => []);
      const defaultPage = await vendorReadScaffold.read(defaultRead.db, {
        filters: {},
        sorts: [],
        pagination: { pageIndex: 0, pageSize: 10 },
        includeCount: false,
      });
      expect(defaultRead.queries).toHaveLength(1);
      expect(defaultRead.queries[0]!.text).not.toContain("total_rollup_");
      expect("sums" in defaultPage).toBe(false);

      const totalsRead = createDispatchDb((sqlText) =>
        sqlText.includes("total_rollup_") ? [[12.5, 3]] : [],
      );
      const totalsPage = await vendorReadScaffold.read(totalsRead.db, {
        filters: {},
        sorts: [],
        pagination: { pageIndex: 0, pageSize: 10 },
        includeCount: false,
        includeTotals: true,
      });
      expect(totalsRead.queries).toHaveLength(2);
      const totalsSql = totalsRead.queries[1]!.text;
      expect(totalsSql).toContain(
        'left join (SELECT ru1."vendorId" AS "ownerId"',
      );
      expect(totalsSql).toContain('GROUP BY ru1."vendorId") "total_rollup_0"');
      expect(totalsSql).toContain('GROUP BY ru1."vendorId") "total_rollup_1"');
      expect(totalsSql).not.toContain('ru1."vendorId" = "Vendor"."id"');
      expect(totalsPage).toMatchObject({
        sums: { spend: 12.5, purchaseCount: 3 },
      });
    });
  });
});

it("uses every declared lexical keyword in its search document", async () => {
  expect(SEARCH_KEYWORDS).toMatchObject({
    shipment: expect.arrayContaining(["orderId"]),
    plant: expect.arrayContaining(["latinName"]),
  });
  const lookup = await loadKernelScaffoldLookup();
  for (const [key, columns] of Object.entries(SEARCH_KEYWORDS)) {
    const port = lookup(entitySchema.parse(key))?.search;
    const query = renderWhereSql(
      port?.document({
        types: sql`NULL`,
        requested: undefined,
        bounded: () => sql`TRUE`,
      }),
    );
    for (const column of columns) expect(query).toContain(`."${column}"::text`);
  }
});
