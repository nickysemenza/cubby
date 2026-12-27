import { DatabaseSync } from "node:sqlite";

import { generatedEntityListFields } from "@cubby/schemas/entity-list-fields";
import { allEntities, entityManifest } from "@cubby/schemas/entity-manifest";
import { and, sql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vite-plus/test";

import { inventoryRepositoryReadSchema } from "~/entity/generated/entity-schema-bindings.inventory.gen";
import { locationRepositoryReadSchema } from "~/entity/generated/entity-schema-bindings.location.gen";
import { purchaseRepositoryReadSchema } from "~/entity/generated/entity-schema-bindings.purchase.gen";
import { runRepositoryReadSchema } from "~/entity/generated/entity-schema-bindings.run.gen";
import type { Database } from "~/server/db";
import {
  inventoryEntry,
  location,
  purchase,
  run,
  shipment,
  vendor,
} from "~/server/db/schema";
import { renderWhereSql } from "~/server/testing/mock-db";

import {
  type AnyOfValue,
  type ListPrepare,
  type DerivedSqlArg,
  declaredRollup,
  declaredRollupTotalJoin,
  derivedSelectSql,
  listPrepare,
  sharedListPrepare,
  ListPreparationScope,
  rowSetSql,
  groupSql,
  ListContext,
} from "./field-compiler";
import { listScaffold } from "./list";

/**
 * One compiled expression per declared list field. Failure modes: a related
 * path joins the outer row instead of correlating, a hierarchy filter stops
 * at direct children or ignores its toggle, a repository value is not the
 * expression its sort orders by, a request-scoped `prepare` runs when no
 * requested field reads it or runs once per consumer, and an Exclude key
 * negates a predicate over data loaded from the include values.
 */
describe("list field compiler", () => {
  const db = {} as Database;
  // Inventory bindings these preparation cases never read.
  const unusedBindings = {
    ownerLedgerPartyId: sql`null::uuid`,
    sourcePurchaseId: sql`null::uuid`,
    locationRole: sql`false`,
    effectiveOwner: () => sql`true`,
    categoryFeature: () => sql`true`,
  };
  const whereSql = (where: ReturnType<typeof and>) =>
    renderWhereSql(where) ?? "";

  it("compiles a related path ending in a hierarchy to EXISTS over its descendants", () => {
    const valuations = listPrepare(async () => new Map<string, number>());
    const scaffold = listScaffold("inventory", inventoryEntry, {
      readSchema: inventoryRepositoryReadSchema,
      derived: {
        valuation: valuations.value(() => sql`0`),
        amount: [sql`unit`, sql`size`],
        ...unusedBindings,
        valuationStatus: valuations.value(() => sql`0`),
      },
    });
    const included = whereSql(
      and(...scaffold.filterPredicates({ categoryFilter: ["CAT-2345"] })),
    );
    expect(included).toMatch(/EXISTS \(SELECT 1 FROM "InventoryEntry" lf0/);
    expect(included).toContain('JOIN "ProductCategory" lf2');
    expect(included).toContain("WITH RECURSIVE descendants");
    expect(included).toContain('lf0."id" = "InventoryEntry"."id"');

    const direct = whereSql(
      and(
        ...scaffold.filterPredicates({
          categoryFilter: ["CAT-2345"],
          includeSubProductCategories: false,
        }),
      ),
    );
    expect(direct).toContain('JOIN "ProductCategory" lf2');
    expect(direct).not.toContain("WITH RECURSIVE");
  });

  it("orders a to-one related path by a correlated scalar subquery", () => {
    const valuations = listPrepare(async () => new Map<string, number>());
    const scaffold = listScaffold("inventory", inventoryEntry, {
      readSchema: inventoryRepositoryReadSchema,
      derived: {
        valuation: valuations.value(() => sql`0`),
        amount: [sql`unit`, sql`size`],
        ...unusedBindings,
        valuationStatus: valuations.value(() => sql`0`),
      },
    });
    const [clause] =
      scaffold.derivedSort({ orderBy: "category", direction: "asc" }) ?? [];
    // The path starts at the outer row's own reference, not a second read
    // of the root by id.
    expect(renderWhereSql(clause)).toMatch(
      /^\(SELECT lf2\."name" FROM "Product" lf1 JOIN "ProductCategory" lf2 .*WHERE \("InventoryEntry"\."productId" = lf1\."id"\) AND \(lf1\."deletedAt" IS NULL\)\) asc nulls last$/i,
    );
    expect(renderWhereSql(clause)).not.toContain('"InventoryEntry" lf0');
  });

  // Purchase's other declared derived fields, which these sorts never read.
  const purchaseFilterOnly = {
    expenseTotal: sql`0`,
    pricedExpenseTotal: sql`0`,
    expenseStatus: sql`0`,
    hasDocuments: sql`false`,
    financialReconciliation: sql`0`,
    reconciliation: sql`0`,
    effectivePurchaser: sql`null`,
  };

  it("keeps a part's declared NULL placement and fixed direction", () => {
    const scaffold = listScaffold("purchase", purchase, {
      readSchema: purchaseRepositoryReadSchema,
      derived: {
        reconciliationGap: [
          { sql: sql`gap`, nulls: "high" },
          { sql: sql`received`, direction: "desc" },
        ],
        vendorId: sql`0`,
        ...purchaseFilterOnly,
      },
    });
    const render = (direction: "asc" | "desc") =>
      scaffold
        .derivedSort({ orderBy: "reconciliationGap", direction })
        ?.map((clause) => renderWhereSql(clause));
    expect(render("desc")).toEqual([
      "gap desc nulls first",
      "received desc nulls last",
    ]);
    expect(render("asc")).toEqual([
      "gap asc nulls last",
      "received desc nulls last",
    ]);
  });

  it("orders a compound derived value part by part", () => {
    const valuations = listPrepare(async () => new Map<string, number>());
    const scaffold = listScaffold("inventory", inventoryEntry, {
      readSchema: inventoryRepositoryReadSchema,
      derived: {
        valuation: valuations.value(() => sql`0`),
        amount: [sql`unit`, sql`size`],
        ...unusedBindings,
        valuationStatus: valuations.value(() => sql`0`),
      },
    });
    expect(
      scaffold
        .derivedSort({ orderBy: "amount", direction: "desc" })
        ?.map((clause) => renderWhereSql(clause)),
    ).toEqual(["unit desc nulls last", "size desc nulls last"]);
  });

  it("orders a derived value by the SQL its repository passes", () => {
    const derived = {
      reconciliationGap: { sql: sql`declared_gap`, projection: "binding" },
      vendorId: sql`0`,
      ...purchaseFilterOnly,
    } satisfies DerivedSqlArg<"purchase">;
    const scaffold = listScaffold("purchase", purchase, {
      readSchema: purchaseRepositoryReadSchema,
      derived,
    });
    const clauses = scaffold.orderBy([
      { orderBy: "reconciliationGap", direction: "desc" },
    ]);
    expect(renderWhereSql(clauses[0])).toBe("declared_gap desc nulls last");
    expect(
      derivedSelectSql(
        "purchase",
        derived,
        "reconciliationGap",
        ListContext.empty,
      ),
    ).toBeNull();
  });

  it("orders a declared rollup by its compiled, live, correlated aggregate", () => {
    const scaffold = listScaffold("purchase", purchase, {
      readSchema: purchaseRepositoryReadSchema,
      derived: {
        reconciliationGap: sql`declared_gap`,
        vendorId: sql`0`,
        ...purchaseFilterOnly,
      },
    });
    const [count] = scaffold.orderBy([
      { orderBy: "expenseCount", direction: "desc" },
    ]);
    expect(renderWhereSql(count)).toMatch(
      /^\(SELECT count\(\*\)::int FROM "Expense" ru1 WHERE \(ru1\."purchaseId" = "Purchase"\."id"\) AND \(ru1\."deletedAt" IS NULL\)\) desc nulls last$/i,
    );
    // Minor-unit money sums exact cents, then reads back as dollars.
    expect(renderWhereSql(declaredRollup("vendor", "spend", vendor))).toMatch(
      /^\(SELECT \(COALESCE\(sum\(ru\d\."costMinor"\), 0\) \/ 100\.0\)::double precision FROM /i,
    );
  });

  it("compiles set-based per-owner rollup joins for whole-set totals and leaves non-rollups null", () => {
    const spend = declaredRollupTotalJoin("vendor", "spend", vendor, "tr0");
    expect(spend).not.toBeNull();
    expect(renderWhereSql(spend!.relation)).toContain(
      'SELECT ru1."vendorId" AS "ownerId"',
    );
    expect(renderWhereSql(spend!.relation)).toContain(
      'GROUP BY ru1."vendorId"',
    );
    expect(renderWhereSql(spend!.relation)).toContain('NOT ru2."future"');
    expect(renderWhereSql(spend!.relation)).toContain(
      'ru1."deletedAt" is null',
    );
    expect(renderWhereSql(spend!.relation)).toContain(
      'ru2."deletedAt" IS NULL',
    );
    expect(renderWhereSql(spend!.on)).toBe('"tr0"."ownerId" = "Vendor"."id"');
    expect(renderWhereSql(spend!.value)).toBe('COALESCE("tr0"."value", 0)');

    const purchaseCount = declaredRollupTotalJoin(
      "vendor",
      "purchaseCount",
      vendor,
      "tr1",
    );
    expect(purchaseCount).not.toBeNull();
    expect(renderWhereSql(purchaseCount!.relation)).toContain(
      'GROUP BY ru1."vendorId"',
    );
    expect(renderWhereSql(purchaseCount!.value)).toBe(
      'COALESCE("tr1"."value", 0)',
    );

    const firstPurchase = declaredRollupTotalJoin(
      "vendor",
      "firstPurchaseDate",
      vendor,
      "tr2",
    );
    expect(firstPurchase).not.toBeNull();
    // min/max keeps NULL rather than coalescing to 0.
    expect(renderWhereSql(firstPurchase!.value)).toBe('"tr2"."value"');

    // Non-rollup derived fields return null so totals keep their existing expression.
    expect(
      declaredRollupTotalJoin("purchase", "expenseTotal", purchase, "tr3"),
    ).toBeNull();
  });

  it("expands a stored filter over a hierarchical reference unless its toggle is off", () => {
    const scaffold = listScaffold("run", run, {
      readSchema: runRepositoryReadSchema,
      derived: {
        stalled: sql`false`,
        needsAttention: sql`false`,
        displayStatus: sql`NULL::text`,
      },
    });
    expect(whereSql(scaffold.where({ parentRunId: ["RUN-2345"] }))).toContain(
      "WITH RECURSIVE descendants",
    );
    expect(
      whereSql(
        scaffold.where({ parentRunId: ["RUN-2345"], includeSubRuns: false }),
      ),
    ).not.toContain("WITH RECURSIVE");
    // An unset toggle-bearing filter leaves the list unexpanded.
    expect(
      whereSql(
        listScaffold("location", location, {
          readSchema: locationRepositoryReadSchema,
          derived: {
            inventoryEntries: sql`0`,
            valuation: listPrepare(async () => null).value(() => sql`0`),
            valuationRollup: sql`0`,
            hasInventory: sql`false`,
            hasImage: sql`false`,
            hasChildren: sql`false`,
            hasAiDescription: sql`false`,
          },
        }).where({}),
      ),
    ).not.toContain("WITH RECURSIVE");
  });

  it("prepares derived data only for a requested field, once per request", async () => {
    let loads = 0;
    const valuations = listPrepare(async () => {
      loads += 1;
      return new Map<string, number>();
    });
    const scaffold = listScaffold("inventory", inventoryEntry, {
      readSchema: inventoryRepositoryReadSchema,
      derived: {
        valuation: valuations.value(() => sql`prepared_valuation`),
        amount: [sql`unit`, sql`size`],
        ...unusedBindings,
        valuationStatus: valuations.value(() => sql`prepared_status`),
      },
    });

    const skipped = await scaffold.context(db, {
      filters: {},
      sorts: [{ orderBy: "createdAt", direction: "desc" }],
      projection: ["id"],
    });
    expect(loads).toBe(0);
    expect(skipped.has(valuations)).toBe(false);
    expect(
      await scaffold.context(db, {
        filters: {},
        sorts: [{ orderBy: "valuation", direction: "asc" }],
        readIntent: "count",
      }),
    ).toBeDefined();
    expect(loads).toBe(0);

    const filters = { valuationStatus: "valued" };
    const context = await scaffold.context(db, {
      filters,
      sorts: [{ orderBy: "valuation", direction: "asc" }],
      projection: ["valuation"],
    });
    expect(loads).toBe(1);
    expect(
      whereSql(and(...scaffold.filterPredicates(filters, context))),
    ).toContain("prepared_status = ANY($");
    expect(
      renderWhereSql(
        scaffold.derivedSort(
          { orderBy: "valuation", direction: "asc" },
          context,
        )?.[0],
      ),
    ).toBe("prepared_valuation asc nulls last");
    expect(loads).toBe(1);
  });

  it("shares only opted-in preparation within one database-bound operation", async () => {
    let sharedLoads = 0;
    const localFilters: unknown[] = [];
    const shared = sharedListPrepare(async () => ++sharedLoads);
    const local = listPrepare(async (_db, filters) => {
      localFilters.push(filters.valuationStatus);
      return 1;
    });
    const scaffold = listScaffold("inventory", inventoryEntry, {
      readSchema: inventoryRepositoryReadSchema,
      derived: {
        valuation: shared.value(() => sql`shared_valuation`),
        valuationStatus: local.value(() => sql`local_status`),
        amount: [sql`unit`, sql`size`],
        ...unusedBindings,
      },
    });
    const preparation = new ListPreparationScope(db);
    await scaffold.context(db, {
      filters: {},
      readIntent: "count",
      preparation,
    });
    expect(sharedLoads).toBe(0);
    const read = (status: string, scope = preparation) =>
      scaffold.context(db, {
        filters: { valuationStatus: status },
        sorts: [{ orderBy: "valuation", direction: "asc" }],
        projection: ["valuation"],
        preparation: scope,
      });
    const contexts = await Promise.all([read("valued"), read("unvalued")]);
    expect(sharedLoads).toBe(1);
    expect(contexts.map((context) => context.get(shared))).toEqual([1, 1]);
    expect(localFilters).toEqual(["valued", "unvalued"]);
    await read("valued", new ListPreparationScope(db));
    expect(sharedLoads).toBe(2);
    const failure = sharedListPrepare(async () => {
      throw new Error("Synthetic prepare failure");
    });
    const failures = await Promise.allSettled([
      preparation.load(failure, db, {}),
      preparation.load(failure, db, {}),
    ]);
    expect(failures.map((result) => result.status)).toEqual([
      "rejected",
      "rejected",
    ]);
  });

  it("negates a predicate only over filter-independent prepared data", async () => {
    const read = async (owners: ListPrepare<readonly string[]>) => {
      const scaffold = listScaffold("inventory", inventoryEntry, {
        readSchema: inventoryRepositoryReadSchema,
        derived: {
          valuation: sql`0`,
          valuationStatus: sql`0`,
          amount: [sql`unit`, sql`size`],
          ...unusedBindings,
          effectiveOwner: owners.predicate<AnyOfValue>(
            (_owners, value) => sql`owner_code IN ${value.values}`,
          ),
        },
      });
      const filters = { ownerLedgerPartyIdExclude: ["LP-2345"] };
      const context = await scaffold.context(db, {
        filters,
        projection: ["id"],
      });
      return whereSql(and(...scaffold.filterPredicates(filters, context)));
    };
    // Exclusion negates possible membership: an unknown owner cannot become
    // a certain match merely because the include predicate is NULL.
    expect(await read(sharedListPrepare(async () => []))).toBe(
      "NOT COALESCE(((owner_code IN ($1)) IS NOT FALSE), false)",
    );
    // A listPrepare load reads the request filters, so its data answers only
    // the include values.
    await expect(read(listPrepare(async () => []))).rejects.toThrow(
      /load it with sharedListPrepare/,
    );
  });

  it("compiles repository membership as an owner semi-join and groups nonmatching owners before the anti-join", () => {
    const set = rowSetSql("expense", "allocationShares", "Expense", {
      allocationShares: sql`SELECT owner, value FROM synthetic_allocations`,
    });
    const condition = sql`row_set.value = 1`;
    const matches = whereSql(set.matches(condition));
    expect(matches).toContain("EXISTS (SELECT 1");
    expect(matches).toContain('row_set."owner" = "Expense"."id"');
    expect(matches).toContain("AND (row_set.value = 1)");

    const optional = whereSql(set.matchesOrEmpty(condition));
    expect(optional).toContain("NOT EXISTS (");
    expect(optional).toContain('GROUP BY row_set."owner"');
    expect(optional).toContain(
      "HAVING NOT bool_or(COALESCE(row_set.value = 1, false))",
    );
    expect(optional).toContain('nonmatching."owner" = "Expense"."id"');
    expect(optional.match(/synthetic_allocations/g)).toHaveLength(1);

    using db = new DatabaseSync(":memory:");
    db.aggregate("bool_or", {
      start: 0,
      step: (matched, value) => Number(Boolean(matched || value)),
    });
    db.exec(`
      CREATE TABLE "Expense" (id INTEGER PRIMARY KEY);
      CREATE TABLE synthetic_allocations (owner INTEGER, value INTEGER);
      INSERT INTO "Expense" VALUES (1), (2), (3), (4), (5);
      INSERT INTO synthetic_allocations VALUES
        (2, 1), (3, 0), (4, 1), (4, 0), (4, NULL), (5, NULL), (NULL, 0);
    `);
    const matching = (predicate: string) =>
      db
        .prepare(`SELECT id FROM "Expense" WHERE ${predicate} ORDER BY id`)
        .all()
        .map((row) => row.id);
    expect(matching(matches)).toEqual([2, 4]);
    expect(matching(optional)).toEqual([1, 2, 4]);
  });

  // A row set's table, `where` columns and terminals are checked when its
  // SQL renders, not by the generator, which cannot see the schema.
  it("resolves every declared row set's columns and references", () => {
    for (const entity of allEntities)
      for (const field of Object.values(
        generatedEntityListFields[entity].derived,
      )) {
        const table = entityManifest[entity].dbTable;
        if (field.shape !== "rows" || table === null) continue;
        // A repository relation's columns are its own SQL's.
        const storage = Object.entries(
          generatedEntityListFields[entity].rows,
        ).find(([key]) => key === field.rows)?.[1].storage.kind;
        if (storage === "repository") continue;
        const set = rowSetSql(entity, field.rows, table);
        expect(() =>
          renderWhereSql(set.matches(sql`${set.column(field)} IS NULL`)),
        ).not.toThrow();
      }
  });

  // A relation row set's entity field that inherits (task project) filters
  // by its effective value, as a `via` terminal does; a plain field reads
  // its column.
  it("reads a relation row set's inherited field effectively", () => {
    const set = rowSetSql("product", "subjectTasks", "Product");
    const column = (name: string) =>
      renderWhereSql(
        set.column({
          path: `subjectTasks.${name}`,
          terminal: {
            kind: "column",
            column: name,
            fieldKind: null,
            options: null,
          },
        }),
      );
    expect(column("status")).toBe('rs1."status"');
    expect(column("projectId")).not.toBe('rs1."projectId"');
  });
});

// Calendar dates must never acquire a timezone shift. UTC wall timestamps
// require the existing household conversion before the calendar bucket.
describe("group dimensions", () => {
  it("infers bounded choices without inferring free text or numbers", () => {
    const keys = generatedEntityListFields.product.grouping.map(
      ({ key }) => key,
    );
    expect(keys).toContain("stockTracked");
    expect(keys).toContain("createdAt");
    expect(keys).not.toContain("name");
    expect(keys).not.toContain("price");
  });
  it("buckets plain dates directly and timestamps in the household calendar", () => {
    const plain = groupSql(
      "purchase",
      { key: "date", bucket: "week" },
      {},
      purchase,
      ListContext.empty,
    );
    const timestamp = groupSql(
      "purchase",
      { key: "createdAt", bucket: "day" },
      {},
      purchase,
      ListContext.empty,
    );
    expect(renderWhereSql(plain.key)).toContain("date_trunc");
    expect(renderWhereSql(plain.key)).not.toContain("AT TIME ZONE");
    expect(renderWhereSql(timestamp.key)).toContain("AT TIME ZONE");
    expect(() =>
      groupSql(
        "purchase",
        { key: "reconciliation", bucket: "day" },
        {},
        purchase,
        ListContext.empty,
      ),
    ).toThrow("does not support day buckets");
  });

  it("preserves declared groupSentinels on projectedRecord dimensions without affecting plain fields", () => {
    const plain = groupSql(
      "shipment",
      { key: "vendorId" },
      { vendorId: sql`vendor_key` },
      shipment,
      ListContext.empty,
    );
    expect(renderWhereSql(plain.key)).not.toContain("__projected_ref");
    expect(renderWhereSql(plain.label!)).not.toContain("__projected_ref");

    const withSentinel = groupSql(
      "shipment",
      { key: "vendorId" },
      {
        vendorId: {
          sql: sql`vendor_key`,
          groupSentinels: { __sentinel__: "Synthetic Sentinel" },
        },
      },
      shipment,
      ListContext.empty,
    );
    const dialect = new PgDialect();
    const keyQuery = dialect.sqlToQuery(withSentinel.key);
    const labelQuery = dialect.sqlToQuery(withSentinel.label!);
    expect(keyQuery.sql).toContain("__projected_ref");
    expect(keyQuery.params).toEqual(["__sentinel__", "__sentinel__"]);
    expect(labelQuery.sql).toContain("__projected_ref");
    expect(labelQuery.params).toEqual(["__sentinel__", "Synthetic Sentinel"]);
  });
});
