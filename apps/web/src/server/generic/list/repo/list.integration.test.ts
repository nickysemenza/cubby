import type { ProductCategoryShortcode } from "@cubby/schemas/identifiers";
import { testUserId } from "@cubby/schemas/testing";
import { and, asc, eq, exists, inArray, sql } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";
import { alias } from "drizzle-orm/pg-core";
import { createRepoEntity } from "tooling/factories/repo";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { emailScaffold } from "~/domains/email/server/repo/email";
import { projectScaffold } from "~/domains/project/server/repo/lookup";
import { ensureRun } from "~/domains/run/server/repo/ensure-run";
import { taskScaffold } from "~/domains/task/server/repo/lookup";
import { taskRepositoryReadSchema } from "~/entity/generated/entity-schema-bindings.task.gen";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { relationalSql } from "~/server/db/helpers/relational-sql";
import { getRelationalDb } from "~/server/db/relational";
import {
  email,
  expense,
  product as productTable,
  purchase,
  task,
  vendor,
} from "~/server/db/schema";
import { entityKernelContextSchema } from "~/server/entity-kernel/adapter";
import { executeEntity } from "~/server/entity-kernel/execute";
import { loadDataQualities } from "~/server/generic/data-quality/repo/hydrate";
import { publishQualityFixtures } from "~/server/testing/quality.fixtures";
import {
  createProductFixture,
  makeProductInput,
} from "~/server/testing/repo.fixtures";
import { createTestRequestContext } from "~/server/testing/request-context";

import { groupSql, ListContext, loadDeclaredRollups } from "./field-compiler";
import { readGroupedQuery } from "./grouped-query";
import { listScaffold } from "./list";

/** Failure modes: correlated filters/sorts disagree with count, relation loading
 * loses page order, deleted rows leak, or count/empty reads load graphs. A
 * window count has no row on an out-of-range page, which must retain its total. */
describe("list selection and relation loading", () => {
  const ctx = withTestDb();
  const scaffold = listScaffold("task", task, {
    readSchema: taskRepositoryReadSchema,
    derived: {
      effectiveTrade: sql`NULL`,
      effectiveDueDate: sql`NULL`,
      completion: sql`NULL`,
      topLevel: sql`true`,
    },
    scopes: { projectScope: () => projectScaffold },
  });

  it("uses one FROM context and preserves the selected order across graph loading", async () => {
    const parent = await insertWithShortcode(ctx.db, "task", {
      name: "Test Parent",
    });
    for (const name of ["Test Zulu", "Test Alpha", "Test Deleted"]) {
      const child = await insertWithShortcode(ctx.db, "task", {
        name,
        parentTaskId: parent.id,
      });
      if (name === "Test Deleted")
        await getDb(ctx.db)
          .update(task)
          .set({ deletedAt: new Date() })
          .where(eq(task.id, child.id));
    }
    const parentTable = alias(task, "parent");
    const where = and(
      scaffold.where({}),
      exists(
        getDb(ctx.db)
          .select({ id: parentTable.id })
          .from(parentTable)
          .where(eq(parentTable.id, task.parentTaskId)),
      ),
    );
    const read = async (readIntent: "page" | "count", pageIndex = 0) => {
      const page = await scaffold.raw(
        ctx.db,
        {
          filters: {},
          sorts: [],
          pagination: { pageIndex, pageSize: 2 },
          readIntent,
        },
        {
          where,
          orderBy: [
            sql`(SELECT p.name FROM "Task" p WHERE p.id = ${task.parentTaskId}) asc`,
            asc(task.name),
          ],
          load: async (where) =>
            (
              await getRelationalDb(ctx.db).query.task.findMany({
                where: { RAW: (table: PgTable) => relationalSql(table, where) },
                with: { parentTask: true },
              })
            ).reverse(),
        },
      );
      return {
        ...page,
        data: page.data.map((row) => ({
          name: row.name,
          parent: row.parentTask?.name,
        })),
      };
    };
    expect(await read("page")).toEqual({
      count: 2,
      hasNextPage: false,
      unresolvedCount: undefined,
      fieldReads: undefined,
      data: [
        { name: "Test Alpha", parent: "Test Parent" },
        { name: "Test Zulu", parent: "Test Parent" },
      ],
    });
    expect(await read("count")).toEqual({
      count: 2,
      data: [],
      hasNextPage: false,
      unresolvedCount: undefined,
    });
    expect(await read("page", 5)).toEqual({
      count: 2,
      data: [],
      hasNextPage: false,
      unresolvedCount: undefined,
    });
    expect(
      await scaffold.raw(
        ctx.db,
        { filters: {}, sorts: [], pagination: { pageIndex: 0, pageSize: 2 } },
        {
          where: sql`FALSE`,
          load: async () => {
            throw new Error("An empty list must not load a graph");
          },
        },
      ),
    ).toEqual({
      count: 0,
      data: [],
      hasNextPage: false,
      unresolvedCount: undefined,
    });
  });

  it("counts an aliased table through its real FROM relation", async () => {
    await insertWithShortcode(ctx.db, "task", { name: "Test Aliased Task" });
    const table = alias(task, "listed_task");
    const page = await listScaffold("task", table, {
      readSchema: taskRepositoryReadSchema,
      derived: {
        effectiveTrade: sql`NULL`,
        effectiveDueDate: sql`NULL`,
        completion: sql`NULL`,
        topLevel: sql`true`,
      },
      scopes: { projectScope: () => projectScaffold },
    }).raw(
      ctx.db,
      { filters: {}, sorts: [], pagination: { pageIndex: 0, pageSize: 2 } },
      { where: notDeleted(table) },
    );
    expect(page.count).toBe(1);
    expect(page.data.map((row) => row.name)).toEqual(["Test Aliased Task"]);
    const qualities = await loadDataQualities(
      ctx.db,
      "task",
      page.data.map((row) => row.id),
    );
    expect(qualities.size).toBe(1);
  });

  it("keeps quality aliases and exact totals when loading an ordered page", async () => {
    const party = await insertWithShortcode(ctx.db, "ledgerParty", {
      kind: "member",
      name: "Synthetic quality reader",
      userId: ctx.actor.userId,
    });
    for (let index = 0; index < 3; index++)
      await insertWithShortcode(ctx.db, "email", {
        ledgerPartyId: party.id,
        mailboxId: "synthetic-quality-reader",
        messageId: `synthetic-quality-${index}`,
        checksum: "a".repeat(64),
        classification: index === 0 ? "uncertain" : "related",
        classificationStage: "decision",
        status: "pending",
      });
    await publishQualityFixtures(ctx.db, "email");
    const reader = emailScaffold;
    for (const pageIndex of [0, 1, 4]) {
      const request = {
        filters: { dataGap: ["email_original_missing"] },
        sorts: [{ orderBy: "dataQuality", direction: "asc" as const }],
        pagination: { pageIndex, pageSize: 2 },
      };
      const expected = await reader.raw(ctx.db, request, {});
      const actual = await reader.raw(ctx.db, request, {
        load: (where) => getDb(ctx.db).select().from(email).where(where),
      });
      expect({
        ...actual,
        data: actual.data.map((row) => row.shortcode),
      }).toEqual({
        ...expected,
        data: expected.data.map((row) => row.shortcode),
      });
      expect(actual.count).toBe(3);
    }
  });
});

// Missing scalar values are unknown contributors; an observed zero remains
// present. Metrics deduplicate a canonical record before every prefix sum.
describe("grouped SQL metric coverage and calendar boundaries", () => {
  const ctx = withTestDb();
  const kernel = () =>
    entityKernelContextSchema.parse(
      createTestRequestContext(ctx.db, {
        auth: { userId: testUserId("test-user-id") },
      }),
    );

  async function product(
    name: string,
    categoryId: ProductCategoryShortcode | null,
  ) {
    return createProductFixture(
      ctx.db,
      makeProductInput({ name, categoryId }),
      ctx.actor,
    );
  }

  it("keeps unknown sums null and counts an observed zero in coverage", async () => {
    const known = await createProductFixture(
      ctx.db,
      makeProductInput({ name: "Known observation", stockTracked: true }),
      ctx.actor,
    );
    const unknown = await createProductFixture(
      ctx.db,
      makeProductInput({ name: "Unknown observation", stockTracked: false }),
      ctx.actor,
    );
    const group = groupSql(
      "product",
      { key: "stockTracked" },
      {},
      productTable,
      ListContext.empty,
    );
    const result = await readGroupedQuery({
      db: ctx.db,
      source: productTable,
      id: sql`${productTable.id}`,
      code: sql`${productTable.shortcode}`,
      where: inArray(productTable.shortcode, [known.id, unknown.id]),
      groups: [group],
      metrics: [
        {
          key: "observed",
          value: sql`CASE WHEN ${productTable.stockTracked} THEN 0 ELSE null END`,
        },
      ],
      order: [sql`${productTable.id} asc`],
      limit: 1,
      offset: 0,
    });
    expect(result.groups).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          path: ["true"],
          metrics: {
            observed: { sum: 0, presentCount: 1, totalCount: 1, coverage: 1 },
          },
        }),
        expect.objectContaining({
          path: ["false"],
          metrics: {
            observed: {
              sum: null,
              presentCount: 0,
              totalCount: 1,
              coverage: 0,
            },
          },
        }),
      ]),
    );
  });

  it("uses household-local timestamp days before month/week/quarter/year bucketing", async () => {
    const item = await product("Calendar edge", null);
    await getDb(ctx.db)
      .update(productTable)
      .set({ createdAt: new Date("2026-04-01T00:30:00.000Z") })
      .where(eq(productTable.shortcode, item.id));
    for (const [bucket, day, end] of [
      ["day", "2026-03-31", "2026-03-31"],
      ["week", "2026-03-30", "2026-04-05"],
      ["month", "2026-03-01", "2026-03-31"],
      ["quarter", "2026-01-01", "2026-03-31"],
      ["year", "2026-01-01", "2026-12-31"],
    ] as const) {
      const result = await executeEntity(kernel(), {
        action: "list",
        entity: "product",
        filters: { ids: [item.id] },
        groupBy: [{ key: "createdAt", bucket }],
      });
      if (result.action !== "list") throw new Error("expected list");
      expect(result.meta.memberships).toEqual([{ id: item.id, path: [day] }]);
      const drilled = await executeEntity(kernel(), {
        action: "list",
        entity: "product",
        filters: { ids: [item.id], createdFrom: day, createdTo: end },
      });
      if (drilled.action !== "list") throw new Error("expected list");
      expect(drilled.items.map((row) => row.id)).toEqual([item.id]);
    }
    const nextMonth = await executeEntity(kernel(), {
      action: "list",
      entity: "product",
      filters: {
        ids: [item.id],
        createdFrom: "2026-04-01",
        createdTo: "2026-04-30",
      },
    });
    if (nextMonth.action !== "list") throw new Error("expected list");
    expect(nextMonth.items).toEqual([]);
  });
});

// Failure mode: a rollup that counts a soft-deleted line, sums in double
// precision, or binds its correlation to the wrong row reads plausible but
// wrong totals. The batched form must match the list's correlated one.
describe("declared rollups", () => {
  const ctx = withTestDb();

  it("loads live, exact rollups for many records in one statement", async () => {
    const seller = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic rollup vendor",
    });
    const orders = await Promise.all(
      ["SYNTHETIC-ROLLUP-A", "SYNTHETIC-ROLLUP-B"].map((orderId) =>
        createRepoEntity(ctx, "purchase", {
          vendorId: seller.output.id,
          orderId,
          defaultProjectId: null,
        }),
      ),
    );
    const line = (purchaseId: string, cost: number, name: string) =>
      createRepoEntity(ctx, "expense", {
        name,
        lineKind: "principal",
        trade: "other",
        cost,
        purchaseId,
        projectId: null,
      });
    await line(orders[0]!.output.id, 0.1, "Synthetic tenth");
    await line(orders[0]!.output.id, 0.2, "Synthetic fifth");
    const removed = await line(orders[0]!.output.id, 50, "Synthetic removed");
    await line(orders[1]!.output.id, 7, "Synthetic other order");
    await getDb(ctx.db)
      .update(expense)
      .set({ deletedAt: new Date() })
      .where(eq(expense.id, removed.entityId));

    const purchases = await loadDeclaredRollups(
      ctx.db,
      "purchase",
      purchase,
      orders.map((order) => order.entityId),
      ["expenseCount", "expenseTotal"],
    );
    expect(purchases.get(orders[0]!.entityId)).toEqual(
      new Map<string, number>([
        ["expenseCount", 2],
        // Exact numeric accumulation: double precision would read 0.30000000000000004.
        ["expenseTotal", 0.3],
      ]),
    );
    expect(purchases.get(orders[1]!.entityId)?.get("expenseCount")).toBe(1);

    const vendors = await loadDeclaredRollups(
      ctx.db,
      "vendor",
      vendor,
      [seller.entityId],
      ["purchaseCount", "expenseCount", "spend"],
    );
    expect(vendors.get(seller.entityId)).toEqual(
      new Map<string, number>([
        ["purchaseCount", 2],
        ["expenseCount", 3],
        ["spend", 7.3],
      ]),
    );
  });

  it("keeps fieldReads opt-in, defaults batch get to stored quality, and chunks large batches", async () => {
    const created = await Promise.all(
      Array.from({ length: 105 }, (_, index) =>
        insertWithShortcode(ctx.db, "task", {
          name: `Batch Task ${String(index).padStart(3, "0")}`,
        }),
      ),
    );
    const shortcodes = created.map((row) => row.shortcode);
    const ids = created.map((row) => row.id);

    const withoutFieldReads = await taskScaffold.get(
      ctx.db,
      [shortcodes[0]!],
      ["id", "name", "dataQuality"],
    );
    expect(withoutFieldReads.fieldReads).toBeUndefined();
    expect(withoutFieldReads.data).toHaveLength(1);
    const singleQuality = withoutFieldReads.data[0]?.dataQuality as
      | { status?: string; gaps?: unknown[] }
      | undefined;
    expect(singleQuality?.status).toBeDefined();
    expect(singleQuality?.status).not.toBe("not_assessed");

    // Multi-record batches chunk across >100 rows and merge fieldReads when opted in.
    const chunked = await taskScaffold.get(
      ctx.db,
      shortcodes,
      ["id", "name", "dataQuality"],
      undefined,
      { includeFieldReads: true },
    );
    expect(chunked.data).toHaveLength(105);
    expect(chunked.fieldReads?.size).toBe(105);
    const batchQuality = chunked.data[0]?.dataQuality as
      | { status?: string }
      | undefined;
    // Unpublished batch rows use stored quality instead of running live checks across N rows.
    expect(batchQuality?.status).toBe("not_assessed");

    const liveOverride = await taskScaffold.get(
      ctx.db,
      shortcodes.slice(0, 2),
      ["id", "dataQuality"],
      undefined,
      { qualitySource: "live" },
    );
    // A batch read promises no row order.
    const sameTask = liveOverride.data.find((row) => row.id === shortcodes[0]);
    expect(sameTask?.dataQuality).toEqual(singleQuality);

    // getByIds chunks too and preserves requested id order.
    const reversedIds = [...ids].reverse();
    const byIds = await taskScaffold.getByIds(ctx.db, reversedIds, ["id"]);
    expect(byIds.fieldReads).toBeUndefined();
    expect(byIds.data.map((row) => row.id)).toEqual([...shortcodes].reverse());
  });
});

// Failure mode: a batch row whose words, lead state and counts disagree with the
// members it folds, on either client.
describe("tree batches", () => {
  const ctx = withTestDb();

  it("words a folded batch of automatic siblings", async () => {
    for (const status of ["completed", "running", "completed"] as const)
      await ensureRun(ctx.db, ctx.actor, {
        purpose: "maintenance",
        trigger: "scheduled",
        status,
      });
    const result = await executeEntity(
      entityKernelContextSchema.parse(createTestRequestContext(ctx.db)),
      {
        action: "list",
        entity: "run",
        filters: {},
        nesting: { scope: "roots", batches: true },
      },
    );
    if (result.action !== "list") throw new Error("expected list");
    expect(result.meta.batches).toMatchObject([
      {
        value: "maintenance",
        count: 3,
        summary: {
          title: "3 Maintenances",
          states: "1 running, 2 completed",
          leadState: "running",
          failedCount: 0,
        },
      },
    ]);
  });
});
