import { nullableWholeCentToMinor } from "@cubby/shared";
import { eq, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test-setup";
import { expect, it } from "vitest";

import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { unwrapDb } from "~/server/db/helpers/core";
import { expense } from "~/server/db/schema";
import {
  createPurchaseEventRecord,
  createPurchaseEventRecords,
} from "~/server/domains/financial-transaction/repo/purchase-event-mutations";
import {
  getConnectedRecords,
  getConnectedRecordsPreview,
} from "~/server/generic/entity-links/repo/connected-records";

import {
  expenseDerivedReadSql,
  expenseDerivedMembershipSql,
  prepareExpenseDerivedRead,
  executeExpenseDerivedBatches,
  executeExpenseDerivedBatch,
  expenseDerivedBatchesSql,
  expenseProjectMembershipSql,
  type ExpenseDerivedBatchRead,
} from "./expense-derived-read";

const ctx = withTestDb();

// Membership means a matching share exists, even when cent rounding gives
// that Project zero cents. Amount filters must not replace this contract.
it("keeps zero-cent Project shares in Expense membership", async () => {
  const small = await insertWithShortcode(ctx.db, "project", {
    name: "Synthetic small-share project",
  });
  const large = await insertWithShortcode(ctx.db, "project", {
    name: "Synthetic large-share project",
  });
  const vendor = await insertWithShortcode(ctx.db, "vendor", {
    name: "Synthetic cent-share vendor",
  });
  const order = await createPurchaseEventRecord(ctx.db, "purchase", {
    vendorId: vendor.id,
    date: "2026-09-20",
  });
  const principals = await createPurchaseEventRecords(
    ctx.db,
    "expense",
    (
      [
        [small.id, 1],
        [large.id, 2],
      ] as const
    ).map(([projectId, cost]) => ({
      name: "Synthetic cent-share principal",
      purchaseId: order.id,
      projectId,
      date: "2026-09-20",
      cost: nullableWholeCentToMinor(cost),
      lineKind: "principal" as const,
      costType: "materials" as const,
      trade: "other" as const,
      future: false,
    })),
  );
  const tax = await createPurchaseEventRecord(ctx.db, "expense", {
    name: "Synthetic cent-share tax",
    purchaseId: order.id,
    date: "2026-09-20",
    cost: 1n,
    lineKind: "tax",
    costType: "services",
    trade: null,
    future: false,
  });
  const scope = { projectIds: [small.id] };
  const cents = await unwrapDb(ctx.db).execute<{ cost: number }>(
    expenseDerivedReadSql("costs", { scope, expenseIds: [tax.id] }),
  );
  expect(cents.rows).toMatchObject([{ cost: 0 }]);
  const preparedCents = await unwrapDb(ctx.db).execute<{ cost: number }>(
    expenseDerivedReadSql("costs", {
      scope,
      source: expenseDerivedReadSql("shares", { expenseIds: [tax.id] }),
    }),
  );
  expect(preparedCents.rows).toMatchObject([{ cost: 0 }]);
  for (const membershipScope of [scope, { trades: ["other"] as const }]) {
    expect(
      await unwrapDb(ctx.db)
        .select({ id: expense.id })
        .from(expense)
        .where(
          sql`${expense.id} = ${tax.id} AND ${expenseDerivedMembershipSql(sql`${expense.id}`, membershipScope, [tax.id])}`,
        ),
    ).toEqual([{ id: tax.id }]);
  }
  const taxProjects = await unwrapDb(ctx.db).execute<{
    expenseId: string;
    projectId: string;
  }>(
    expenseProjectMembershipSql({
      expenseIds: { select: sql`SELECT ${tax.id}::uuid AS id` },
    }),
  );
  expect(taxProjects.rows).toEqual(
    expect.arrayContaining([
      { expenseId: tax.id, projectId: small.id },
      { expenseId: tax.id, projectId: large.id },
    ]),
  );
  expect(taxProjects.rows).toHaveLength(2);
  const smallTax = await unwrapDb(ctx.db).execute<{
    expenseId: string;
    projectId: string;
  }>(
    expenseProjectMembershipSql({
      expenseIds: [tax.id],
      projectIds: sql`SELECT ${small.id}::uuid AS id`,
    }),
  );
  expect(smallTax.rows).toEqual([{ expenseId: tax.id, projectId: small.id }]);
  const source = { entityKind: "project" as const, entityId: small.shortcode };
  const vendors = await getConnectedRecords(ctx.db, {
    source,
    viewKey: "relation:vendors",
    targetIds: [vendor.shortcode],
  });
  expect(vendors.totalCount).toBe(1);
  expect(vendors.items[0]?.target.entityId).toBe(vendor.shortcode);
  expect(
    vendors.items[0]?.paths.map((path) => path.map((node) => node.entityId)),
  ).toEqual(
    expect.arrayContaining(
      [principals[0]!.shortcode, tax.shortcode].map((expenseShortcode) => [
        small.shortcode,
        expenseShortcode,
        order.shortcode,
        vendor.shortcode,
      ]),
    ),
  );
  expect(vendors.items[0]?.paths).toHaveLength(2);
  const reverse = await getConnectedRecords(ctx.db, {
    source: { entityKind: "expense", entityId: tax.shortcode },
    viewKey: "entity:project",
  });
  expect(reverse.totalCount).toBe(2);
  expect(reverse.items.map((item) => item.target.entityId).sort()).toEqual(
    [small.shortcode, large.shortcode].sort(),
  );
  const preview = await getConnectedRecordsPreview(ctx.db, { source });
  expect(
    preview.views.find((view) => view.viewKey === "entity:vendor"),
  ).toMatchObject(vendors);
});

// Broad relational scopes must not turn into poorly estimated opaque arrays.
it("keeps broad prepared scopes set-based and sparse scopes on full sibling weights", async () => {
  const vendor = await insertWithShortcode(ctx.db, "vendor", {
    name: "Synthetic scope vendor",
  });
  const project = await insertWithShortcode(ctx.db, "project", {
    name: "Synthetic scope project",
    defaultTrade: "other",
  });
  const purchaseCount = 32;
  const purchases = await createPurchaseEventRecords(
    ctx.db,
    "purchase",
    Array.from({ length: purchaseCount }, () => ({
      vendorId: vendor.id,
      defaultProjectId: project.id,
      date: "2026-09-20",
    })),
  );
  const firstPurchase = purchases[0]!;
  const lines = await createPurchaseEventRecords(
    ctx.db,
    "expense",
    purchases.flatMap((purchase) =>
      (["principal", "principal", "tax"] as const).map((lineKind) => ({
        name: "Synthetic scope line",
        purchaseId: purchase.id,
        date: "2026-09-20",
        cost: nullableWholeCentToMinor(lineKind === "tax" ? 0.01 : 1),
        lineKind,
        costType: "materials" as const,
        trade: null,
        future: false,
      })),
    ),
  );
  const firstTax = lines.find(
    (line) => line.purchaseId === firstPurchase.id && line.lineKind === "tax",
  )!.id;
  await unwrapDb(ctx.db).execute(sql`ANALYZE "Expense", "Purchase"`);
  type Node = {
    "Node Type": string;
    "Subplan Name"?: string;
    "Plan Rows": number;
    "Actual Rows": number;
    "Actual Loops": number;
    Plans?: Node[];
  };
  const prepared = await prepareExpenseDerivedRead(ctx.db, {});
  const result = await unwrapDb(ctx.db).execute<{
    "QUERY PLAN": { Plan: Node }[];
  }>(
    sql`EXPLAIN (ANALYZE, FORMAT JSON) ${expenseDerivedReadSql("shares", { expenseIds: prepared.expenseIds })}`,
  );
  let cteRowsVisited = 0;
  const selected: Node[] = [];
  const visit = (node: Node) => {
    if (node["Subplan Name"] === "CTE selected_expense") selected.push(node);
    if (node["Node Type"] === "CTE Scan")
      cteRowsVisited += node["Actual Rows"] * node["Actual Loops"];
    for (const child of node.Plans ?? []) visit(child);
  };
  const plan = result.rows[0]!["QUERY PLAN"][0]!.Plan;
  visit(plan);
  expect(plan["Actual Rows"]).toBe(purchaseCount * 4);
  expect(cteRowsVisited).toBeLessThan(purchaseCount * 3 * 20);
  expect(selected.length).toBeGreaterThan(0);
  for (const node of selected)
    expect(node["Plan Rows"]).toBeGreaterThan(node["Actual Rows"] / 4);
  // The sparse case reaches allocation through a prepared relational scope.
  const sparse = await prepareExpenseDerivedRead(ctx.db, {
    purchaseId: firstPurchase!.shortcode,
    lineKind: "tax",
  });
  const shares = await unwrapDb(ctx.db).execute<{ attributedCents: string }>(
    expenseDerivedReadSql("shares", { expenseIds: sparse.expenseIds }),
  );
  expect(shares.rows.map((row) => row.attributedCents).sort()).toEqual([
    "0",
    "1",
  ]);
  // Trade and cost-type projections must retain rounded adjustment shares
  // and Project-inherited trade independently of the projected dimensions.
  for (const scope of [
    { trades: ["other"] as const },
    { costTypes: ["materials"] as const },
    { trades: ["other"] as const, categoryPresence: "none" as const },
    { costTypes: ["materials"] as const, projectIds: [project.id] },
    { presence: "has" as const },
    { projectIds: [], presence: "has" as const },
    { projectIds: [project.id], presence: "none" as const },
  ]) {
    const costs = await unwrapDb(ctx.db).execute<{
      expenseId: string;
      cost: number;
    }>(
      expenseDerivedReadSql("costs", { scope, expenseIds: sparse.expenseIds }),
    );
    expect(costs.rows).toMatchObject([{ expenseId: firstTax!, cost: 0.01 }]);
    // Membership consumes IDs, but its trade and Project constraints still
    // follow complete, rounded shares and must return each Expense once.
    expect(
      await unwrapDb(ctx.db)
        .select({ id: expense.id })
        .from(expense)
        .where(
          sql`${expense.id} = ${firstTax!} AND ${expenseDerivedMembershipSql(sql`${expense.id}`, scope, sparse.expenseIds)}`,
        ),
    ).toEqual([{ id: firstTax! }]);
  }
  expect(
    await unwrapDb(ctx.db)
      .select({ id: expense.id })
      .from(expense)
      .where(
        sql`${expense.id} = ${firstTax!} AND ${expenseDerivedMembershipSql(sql`${expense.id}`, { presence: "none" }, sparse.expenseIds)}`,
      ),
  ).toEqual([]);
  const scope = { projectIds: [project.id] };
  const contexts = {
    broad: { ...prepared, scope },
    single: {
      ...prepared,
      scope,
      expenseIds: [firstTax!],
      where: eq(expense.id, firstTax!),
    },
  };
  const projection = (read: ExpenseDerivedBatchRead) =>
    read
      .select({
        cents: sql<number>`coalesce(round(sum(${read.cost}::numeric) * 100), 0)::int`,
      })
      .where(read.where);
  const projections = (
    reads: Readonly<Record<string, ExpenseDerivedBatchRead>>,
  ) => ({
    broad: projection(reads.broad!),
    single: projection(reads.single!),
  });
  const batch = await unwrapDb(ctx.db).execute<{
    "QUERY PLAN": { Plan: Node }[];
  }>(
    sql`EXPLAIN (ANALYZE, FORMAT JSON) ${expenseDerivedBatchesSql(ctx.db, contexts, projections)}`,
  );
  selected.length = 0;
  cteRowsVisited = 0;
  visit(batch.rows[0]!["QUERY PLAN"][0]!.Plan);
  expect(selected.length).toBeGreaterThan(0);
  for (const node of selected)
    expect(node["Plan Rows"]).toBeGreaterThan(node["Actual Rows"] / 4);
  expect(cteRowsVisited).toBeLessThan(600 * 40);
  const combined = await executeExpenseDerivedBatches(
    ctx.db,
    contexts,
    projections,
  );
  expect(combined).toEqual({
    broad: [{ cents: purchaseCount * 201 }],
    single: [{ cents: 1 }],
  });
  const single = await executeExpenseDerivedBatch(
    ctx.db,
    contexts.single,
    (read) => ({ single: projection(read) }),
  );
  expect(combined.single).toEqual(single.single);
});
