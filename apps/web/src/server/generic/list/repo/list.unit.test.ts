import { and, getTableColumns, isNotNull, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { describe, expect, it, vi } from "vite-plus/test";
import { z } from "zod";

import { productRepositoryReadSchema } from "~/entity/generated/entity-schema-bindings.product.gen";
import { productCategoryRepositoryReadSchema } from "~/entity/generated/entity-schema-bindings.productCategory.gen";
import { taskRepositoryReadSchema } from "~/entity/generated/entity-schema-bindings.task.gen";
import type { Database } from "~/server/db";
import { createDatabase } from "~/server/db/database-runtime";
import { product, productCategory, task } from "~/server/db/schema";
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
      // intentionally capped global-command candidate query.
      expect(sql).not.toContain("LIMIT");
    });
  });

  describe("orderBy", () => {
    it("falls back to the id tie-breaker with no sorts requested", () => {
      const clauses = scaffold.orderBy([]);
      expect(clauses.length).toBeGreaterThan(0);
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

  describe("readColumns pruning, lookahead count short-circuit, and parallelization", () => {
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

    it("short-circuits countWhere via limit+1 when rows fit on the page, and overlaps countWhere with hydration when more rows exist", async () => {
      const taskReadScaffold = listScaffold("task", task, {
        readSchema: syntheticTaskReadSchema,
        read: {
          bindings: (bind) => [
            bind(z.object({ projectName: z.string().nullable() }), () => ({
              projectName: null,
            })),
          ],
        },
      });

      // 1. Short page (2 rows for pageSize 5): ONE query, ZERO count(*).
      const short = createDispatchDb(() => [
        ["uuid-1", "TSK-4K7M", "Task A"],
        ["uuid-2", "TSK-8R2T", "Task B"],
      ]);
      const shortPage = await taskReadScaffold.read(short.db, {
        filters: {},
        sorts: [],
        pagination: { pageIndex: 0, pageSize: 5 },
        includeCount: true,
        projection: ["name"],
      });
      expect(short.queries).toHaveLength(1);
      expect(short.queries[0]!.text.toLowerCase()).not.toContain("count(");
      expect(shortPage.count).toBe(2);
      expect(shortPage.hasNextPage).toBe(false);
      expect(shortPage.data).toHaveLength(2);

      // 2. Empty first page: ONE query, exact count 0.
      const emptyFirst = createDispatchDb(() => []);
      const emptyFirstPage = await taskReadScaffold.read(emptyFirst.db, {
        filters: {},
        sorts: [],
        pagination: { pageIndex: 0, pageSize: 5 },
        includeCount: true,
        projection: ["name"],
      });
      expect(emptyFirst.queries).toHaveLength(1);
      expect(emptyFirstPage.count).toBe(0);
      expect(emptyFirstPage.hasNextPage).toBe(false);

      // 3. Empty page at offset > 0: falls back to countWhere.
      const emptyLater = createDispatchDb((sqlText) =>
        sqlText.toLowerCase().includes("count(") ? [[3]] : [],
      );
      const emptyLaterPage = await taskReadScaffold.read(emptyLater.db, {
        filters: {},
        sorts: [],
        pagination: { pageIndex: 2, pageSize: 5 },
        includeCount: true,
        projection: ["name"],
      });
      expect(emptyLater.queries).toHaveLength(2);
      expect(emptyLaterPage.count).toBe(3);
      expect(emptyLaterPage.hasNextPage).toBe(false);

      // 4. Full page with lookahead row (3 rows for pageSize 2): trims lookahead AND starts countWhere before hydration finishes.
      const events: string[] = [];
      const hydrateGate = Promise.withResolvers<void>();
      const overlappingScaffold = listScaffold("task", task, {
        readSchema: syntheticTaskReadSchema,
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
                z.object({ projectName: z.string().nullable() }),
                () => ({
                  projectName: null,
                }),
              ),
            ];
          },
        },
      });
      const makeTaskTableRow = (id: string, shortcode: string, name: string) =>
        Object.keys(getTableColumns(task)).map((column) => {
          if (column === "id") return id;
          if (column === "shortcode") return shortcode;
          if (column === "name") return name;
          if (column === "createdAt" || column === "updatedAt")
            return "2026-01-01 00:00:00+00";
          return null;
        });
      const full = createDispatchDb((sqlText) => {
        if (sqlText.toLowerCase().includes("count(")) {
          events.push("count-query");
          return [[7]];
        }
        return [
          makeTaskTableRow("uuid-1", "TSK-4K7M", "Task 1"),
          makeTaskTableRow("uuid-2", "TSK-8R2T", "Task 2"),
          makeTaskTableRow("uuid-3", "TSK-9P3Q", "Lookahead Task 3"),
        ];
      });
      const pending = overlappingScaffold.read(full.db, {
        filters: {},
        sorts: [],
        pagination: { pageIndex: 0, pageSize: 2 },
        includeCount: true,
        projection: ["projectName"],
      });
      await vi.waitFor(() => {
        expect(events).toContain("count-query");
        expect(events).toContain("hydrate-start");
      });
      // Count query ran while hydration was still paused!
      expect(events).not.toContain("hydrate-end");
      hydrateGate.resolve();
      const fullPage = await pending;
      expect(fullPage.data).toHaveLength(2);
      expect(fullPage.count).toBe(7);
      expect(fullPage.hasNextPage).toBe(true);
    });

    it("does not re-evaluate list filter predicates in the second-stage grouped row fetch", async () => {
      const taskReadScaffold = listScaffold("task", task, {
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
  });
});
