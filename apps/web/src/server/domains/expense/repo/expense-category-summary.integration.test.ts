import { financialTransactionFiltersSchema } from "@cubby/schemas/financial-transaction";
import type { ExpenseFlowSankeyOut } from "@cubby/schemas/project";
import { splitExpenseInput } from "@cubby/schemas/purchase";
import { spendingCategorySummarySchema } from "@cubby/schemas/spending-classification";
import { nullableWholeCentToMinor } from "@cubby/shared";
import { and, eq, sql } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";
import { createRepoEntity, createRepoIdentity } from "tooling/factories/repo";
import { withTestDb } from "tooling/test/test-setup";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { expenseCostDollarsSql } from "~/server/db/computed/expense-aggregate-sql";
import {
  getDb,
  unwrapDb,
  withTransactionDatabase,
} from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { relationalSql } from "~/server/db/helpers/relational-sql";
import { getRelationalDb } from "~/server/db/relational";
import { expense, ledgerParty } from "~/server/db/schema";
import { expenseAnalyzeWorkflow } from "~/server/domains/expense/operations/expense.server";
import {
  financialTransactionScaffold,
  updateFinancialTransaction,
} from "~/server/domains/financial-transaction/repo/financial-transaction";
import {
  createPurchaseEventRecord,
  createPurchaseEventRecords,
  insertPurchaseEventRows,
} from "~/server/domains/financial-transaction/repo/purchase-event-mutations";
import { loadExpenseAllocations } from "~/server/domains/household-contribution/repo/allocation";
import {
  readPurchaseById,
  splitExpense,
} from "~/server/domains/purchase/repo/purchase";
import { selectStaleRecipeIds } from "~/server/domains/recipe/repo/totals";
import { findOrCreateVendor } from "~/server/domains/vendor/repo/vendor";
import {
  getConnectedRecords,
  getConnectedRecordsPreview,
} from "~/server/generic/entity-links/repo/connected-records";
import { rowKey } from "~/server/kernel/keys";
import { dependentScope } from "~/server/kernel/testing/dependent-scope.fixtures";
import {
  captureBackgroundQueue,
  drainDerivedRefreshFrontier,
  drainRecipeRefreshJobs,
} from "~/server/testing/background-queue";
import {
  createIngredientFixture,
  createProductIdentityFixture,
  createRecipeFixture,
  ingredientRef,
  insertEntityFixtures,
  makeProductInput,
  makeRecipeInput,
} from "~/server/testing/repo.fixtures";
import { createTestRequestContext } from "~/server/testing/request-context";

import {
  executeExpenseDerivedBatch,
  executeExpenseDerivedBatches,
  expenseDerivedBatchesSql,
  expenseDerivedMembershipSql,
  expenseDerivedReadSql,
  expenseProjectMembershipSql,
  type ExpenseDerivedBatchRead,
} from "./expense-derived-read";
import { expenseFlowSankey } from "./flow-sankey";
import { prepareExpenseDerivedRead } from "./lookup";
import { recomputeRecipesForPriceAffectedProducts } from "./price-affected-recipes";

// Public reads must retain line classification and never turn settlement amounts into item spend.
describe("live Expense category summaries", () => {
  const ctx = withTestDb();
  it("exposes mixed Purchase dollars and transaction context without invented dollars", async () => {
    const tools = await insertWithShortcode(ctx.db, "spendingCategory", {
      name: "Synthetic tools",
    });
    const food = await insertWithShortcode(ctx.db, "spendingCategory", {
      name: "Synthetic food",
    });
    const vendor = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic summary vendor",
    });
    const purchase = await createPurchaseEventRecord(ctx.db, "purchase", {
      vendorId: vendor.id,
      date: "2026-09-20",
      itemizationExpectation: "not_expected",
    });
    for (const [name, cost, category] of [
      ["Synthetic tool", 30, tools],
      ["Synthetic food item", 20, food],
    ] as const)
      await createPurchaseEventRecord(ctx.db, "expense", {
        name,
        cost: nullableWholeCentToMinor(cost),
        spendingCategoryId: category.id,
        purchaseId: purchase.id,
        date: "2026-09-20",
        costType: "materials",
        trade: "other",
        lineKind: "principal",
        lineBasis: "item_line",
      });
    // The final tax line must contribute even beyond 25 linked records.
    // Free classified lines cross that boundary without changing the money.
    await withTransactionDatabase(ctx.db, async (db) => {
      for (let index = 0; index < 23; index++) {
        await createRepoIdentity({ db, actor: ctx.actor }, "expense", {
          name: `Synthetic free classified line ${index}`,
          cost: 0,
          spendingCategoryId: tools.shortcode,
          purchaseId: purchase.shortcode,
          date: "2026-09-20",
          costType: "materials",
          trade: "other",
          lineKind: "principal",
          lineBasis: "item_line",
        });
      }
    });
    await createPurchaseEventRecord(ctx.db, "expense", {
      name: "Sales tax",
      cost: 500n,
      purchaseId: purchase.id,
      date: "2026-09-20",
      costType: "materials",
      trade: "other",
      lineKind: "tax",
    });
    const purchaseRead = await readPurchaseById(ctx.db, purchase.id);
    const summary = spendingCategorySummarySchema.parse(
      purchaseRead.spendingCategorySummary,
    );
    expect(summary).toMatchObject({
      state: "mixed",
      lineCount: 26,
      categorizedLineCount: 26,
      uncategorizedLineCount: 0,
      complete: true,
      amountsKnown: true,
    });
    expect(summary.categories).toEqual(
      expect.arrayContaining([
        { id: tools.shortcode, name: tools.name, amount: 33 },
        { id: food.shortcode, name: food.name, amount: 22 },
      ]),
    );
    const account = await createRepoEntity(ctx, "financialAccount", {
      name: "Synthetic summary cash",
      identity: { kind: "cash" },
    });
    const source = await createRepoEntity(ctx, "financialTransaction", {
      accountId: account.output.id,
      kind: "purchase",
      status: "posted",
      amount: 25,
      postedDate: "2026-09-20",
      allocations: [{ purchaseId: purchase.shortcode, amount: 25 }],
    });
    const transactionSummary = spendingCategorySummarySchema.parse(
      source.output.spendingCategorySummary,
    );
    expect(transactionSummary).toMatchObject({
      state: "mixed",
      lineCount: 26,
      complete: true,
      amountsKnown: false,
    });
    expect(transactionSummary.categories).toEqual(
      expect.arrayContaining([
        { id: tools.shortcode, name: tools.name, amount: null },
        { id: food.shortcode, name: food.name, amount: null },
      ]),
    );
    const listed = await financialTransactionScaffold.read(ctx.db, {
      filters: financialTransactionFiltersSchema.parse({}),
      sorts: [],
      pagination: { pageIndex: 0, pageSize: 20 },
    });
    expect(
      listed.data.find((row) => row.id === source.output.id)
        ?.spendingCategorySummary,
    ).toEqual(transactionSummary);
    expect(
      purchaseRead.dataQuality.gaps.map((entry) => entry.check),
    ).not.toContain("purchase_spending_category");
    expect(
      source.output.dataQuality.gaps.map((entry) => entry.check),
    ).not.toContain("financial_transaction_spending_category");
    const explicit = await updateFinancialTransaction(
      ctx.db,
      source.output.id,
      {
        itemizationExpectation: "required",
      },
      ctx.actor,
    );
    expect(explicit.output).toMatchObject({
      itemizationExpectation: "required",
      coverage: { expectation: "required" },
      fieldResolutions: {
        itemizationExpectation: {
          mode: "explicit",
          storedValue: "required",
          value: "required",
        },
      },
    });
    const inherited = await updateFinancialTransaction(
      ctx.db,
      source.output.id,
      {
        itemizationExpectation: null,
      },
      ctx.actor,
    );
    expect(inherited.output).toMatchObject({
      itemizationExpectation: null,
      fieldResolutions: {
        itemizationExpectation: {
          mode: "inherit",
          storedValue: null,
          value: "not_expected",
          sourceEntity: {
            entityKind: "purchase",
            entityId: purchase.shortcode,
          },
        },
      },
    });
  });
  it("distinguishes unknown adjustment weights from missing price or project context", async () => {
    const category = await insertWithShortcode(ctx.db, "spendingCategory", {
      name: "Synthetic known adjustment purpose",
    });
    const vendor = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic unpriced vendor",
    });
    const purchase = await createPurchaseEventRecord(ctx.db, "purchase", {
      vendorId: vendor.id,
      date: "2026-09-20",
    });
    for (const [name, cost, lineKind] of [
      ["Unpriced classified principal", null, "principal"],
      ["Unclassified tax", 5, "tax"],
    ] as const) {
      await createPurchaseEventRecord(ctx.db, "expense", {
        name,
        cost: nullableWholeCentToMinor(cost),
        lineKind,
        spendingCategoryId: lineKind === "principal" ? category.id : null,
        purchaseId: purchase.id,
        date: "2026-09-20",
        costType: "materials",
      });
    }
    const summary = async () =>
      (await readPurchaseById(ctx.db, purchase.id)).spendingCategorySummary;
    expect(await summary()).toMatchObject({
      state: "partial",
      categorizedLineCount: 1,
      uncategorizedLineCount: 1,
      complete: false,
      amountsKnown: false,
    });
    await createPurchaseEventRecord(ctx.db, "expense", {
      name: "Automatic tax without known principal weights",
      cost: 200n,
      lineKind: "tax",
      purchaseId: purchase.id,
      date: "2026-09-20",
      costType: "materials",
    });
    expect(await summary()).toMatchObject({
      state: "partial",
      categorizedLineCount: 1,
      uncategorizedLineCount: 2,
      complete: false,
      amountsKnown: false,
    });
  });
  it("keeps unclassified and unknown-cost lines visible without guessing a category", async () => {
    const category = await insertWithShortcode(ctx.db, "spendingCategory", {
      name: "Synthetic known purpose",
    });
    const vendor = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic summary vendor",
    });
    const purchase = await createPurchaseEventRecord(ctx.db, "purchase", {
      vendorId: vendor.id,
      date: "2026-09-20",
    });
    await createPurchaseEventRecord(ctx.db, "expense", {
      lineKind: "principal",
      name: "Known line",
      cost: 2000n,
      spendingCategoryId: category.id,
      purchaseId: purchase.id,
      date: "2026-09-20",
      costType: "materials",
      trade: "other",
    });
    await createPurchaseEventRecord(ctx.db, "expense", {
      lineKind: "principal",
      name: "Unclassified unknown cost",
      cost: null,
      purchaseId: purchase.id,
      date: "2026-09-20",
      costType: "materials",
      trade: "other",
    });
    const summary = spendingCategorySummarySchema.parse(
      (await readPurchaseById(ctx.db, purchase.id)).spendingCategorySummary,
    );
    expect(summary).toEqual({
      state: "partial",
      categories: [{ id: category.shortcode, name: category.name, amount: 20 }],
      lineCount: 2,
      categorizedLineCount: 1,
      uncategorizedLineCount: 1,
      complete: false,
      amountsKnown: false,
    });
  });
});

describe("expense scope plan", () => {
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
    const source = {
      entityKind: "project" as const,
      entityId: small.shortcode,
    };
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
        expenseDerivedReadSql("costs", {
          scope,
          expenseIds: sparse.expenseIds,
        }),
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
});

describe("expenseFlowSankey", () => {
  const ctx = withTestDb();

  const principal = (
    name: string,
    cost: number,
    links: Pick<
      typeof expense.$inferInsert,
      "projectId" | "spendingCategoryId"
    >,
  ) =>
    createPurchaseEventRecord(ctx.db, "expense", {
      name: `synthetic flow ${name}`,
      cost: nullableWholeCentToMinor(cost),
      lineKind: "principal",
      date: "2026-09-20",
      costType: "materials",
      trade: "other",
      future: false,
      ...links,
    });

  const linkValue = (
    sankey: ExpenseFlowSankeyOut,
    source: string,
    target: string,
  ) =>
    sankey.links.find(
      (link) => link.source === source && link.target === target,
    )?.value;

  it("splits by funder weights, nets Credits within a path, and reconciles to the filtered net", async () => {
    const [first, second] = await insertEntityFixtures(
      ctx.db,
      ledgerParty,
      "ledgerParty",
      ["LPY-FL01", "LPY-FL02"].map((shortcode, index) => ({
        name: `Synthetic funder ${index + 1}`,
        shortcode,
        kind: "member",
      })),
    );
    if (!first || !second) throw new Error("Expected two funders");
    const renovation = await insertWithShortcode(ctx.db, "project", {
      name: "Synthetic flow project",
    });
    const home = await insertWithShortcode(ctx.db, "spendingCategory", {
      name: "Synthetic flow home",
    });
    const fixtures = await insertWithShortcode(ctx.db, "spendingCategory", {
      name: "Synthetic flow fixtures",
      parentId: home.id,
    });
    const travel = await insertWithShortcode(ctx.db, "spendingCategory", {
      name: "Synthetic flow travel",
    });

    const shared = await principal("shared purchase", 100, {
      projectId: renovation.id,
      spendingCategoryId: fixtures.id,
    });
    const credit = await principal("credit", -30, {
      projectId: renovation.id,
      spendingCategoryId: home.id,
    });
    await principal("refund without funder", -10, {
      spendingCategoryId: travel.id,
    });
    await insertPurchaseEventRows(ctx.db, "ExpenseAttribution", [
      {
        expenseId: shared.id,
        role: "funder",
        ledgerPartyId: first.id,
        weight: 3,
      },
      {
        expenseId: shared.id,
        role: "funder",
        ledgerPartyId: second.id,
        weight: 1,
      },
      {
        expenseId: credit.id,
        role: "funder",
        ledgerPartyId: first.id,
        weight: 1,
      },
    ]);

    const filters = { search: "synthetic flow" };
    const sankey = await expenseFlowSankey(ctx.db, filters);
    const projectNode = `project:${renovation.shortcode}`;
    const homeNode = `spendingCategory:${home.shortcode}`;

    // 100 splits 75 / 25 by weight; the -30 Credit nets inside the first
    // funder's path rather than drawing a negative link.
    expect(linkValue(sankey, "funder:LPY-FL01", projectNode)).toBe(45);
    expect(linkValue(sankey, "funder:LPY-FL02", projectNode)).toBe(25);
    expect(linkValue(sankey, projectNode, homeNode)).toBe(70);
    expect(sankey.nonPositivePaths).toEqual([
      {
        funder: "funder:unknown",
        project: "project:none",
        category: `spendingCategory:${travel.shortcode}`,
        net: -10,
      },
    ]);

    const analysis = await expenseAnalyzeWorkflow(ctx.db, {
      filters,
      rowDimension: "trade",
      comparison: "none",
      spendingCategoryRollup: "none",
    });
    if (analysis.status !== "ready") throw new Error(analysis.status);
    const filteredNet = analysis.totals.scope.current.net;
    expect(filteredNet).toBe(60);
    expect(sankey.totals).toEqual({ net: 60, linked: 70, nonPositive: -10 });
    const columnTotal = (column: "funder" | "project") =>
      sankey.links
        .filter((link) => link.source.startsWith(`${column}:`))
        .reduce((sum, link) => sum + link.value, 0);
    expect(columnTotal("funder")).toBe(sankey.totals.linked);
    expect(columnTotal("project")).toBe(sankey.totals.linked);
    expect(
      sankey.totals.linked +
        sankey.nonPositivePaths.reduce((sum, path) => sum + path.net, 0),
    ).toBe(filteredNet);

    // Plan §6: funder links are not filterable; the Ledger has no funder filter.
    expect(
      sankey.links
        .filter((link) => link.source.startsWith("funder:"))
        .map((link) => link.filter),
    ).toEqual(
      sankey.links
        .filter((link) => link.source.startsWith("funder:"))
        .map(() => null),
    );
    expect(
      sankey.links.find((link) => link.target === homeNode)?.filter,
    ).toEqual({
      project: renovation.shortcode,
      includeSubProjects: "false",
      spendingCategory: home.shortcode,
      includeSubSpendingCategories: "true",
    });
  });

  it("keeps each Expense's ledger funder cents when one share rounds across paths", async () => {
    const funders = await insertEntityFixtures(
      ctx.db,
      ledgerParty,
      "ledgerParty",
      ["LPY-FL11", "LPY-FL12"].map((shortcode, index) => ({
        name: `Synthetic split funder ${index + 1}`,
        shortcode,
        kind: "member",
      })),
    );
    const vendor = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic flow vendor",
    });
    const purchase = await createPurchaseEventRecord(ctx.db, "purchase", {
      vendorId: vendor.id,
      date: "2026-09-20",
    });
    for (const name of ["Synthetic split tools", "Synthetic split food"]) {
      const category = await insertWithShortcode(ctx.db, "spendingCategory", {
        name,
      });
      await createPurchaseEventRecord(ctx.db, "expense", {
        name: `${name} line`,
        cost: 1000n,
        spendingCategoryId: category.id,
        purchaseId: purchase.id,
        date: "2026-09-20",
        costType: "materials",
        trade: "other",
        lineKind: "principal",
        lineBasis: "item_line",
      });
    }
    // 2 cents of tax round to 1 cent per category path.
    const tax = await createPurchaseEventRecord(ctx.db, "expense", {
      name: "synthetic flow split tax",
      cost: 2n,
      purchaseId: purchase.id,
      date: "2026-09-20",
      costType: "materials",
      trade: "other",
      lineKind: "tax",
    });
    await insertPurchaseEventRows(
      ctx.db,
      "ExpenseAttribution",
      funders.map((funder) => ({
        expenseId: tax.id,
        role: "funder" as const,
        ledgerPartyId: funder!.id,
        weight: 1,
      })),
    );

    const ledger = (
      await loadExpenseAllocations(ctx.db, { expenseIds: [tax.id] })
    ).filter((row) => row.role === "funder");
    expect(ledger.map((row) => [row.allocationKey, row.cents]).sort()).toEqual([
      ["LPY-FL11", 1n],
      ["LPY-FL12", 1n],
    ]);

    const sankey = await expenseFlowSankey(ctx.db, {
      search: "synthetic flow split tax",
    });
    expect(linkValue(sankey, "funder:LPY-FL11", "project:none")).toBe(0.01);
    expect(linkValue(sankey, "funder:LPY-FL12", "project:none")).toBe(0.01);
    expect(sankey.totals).toEqual({ net: 0.02, linked: 0.02, nonPositive: 0 });
  });
});

describe("atomic split classification intent", () => {
  const ctx = withTestDb();
  async function fixture() {
    const originalCategory = await insertWithShortcode(
      ctx.db,
      "spendingCategory",
      { name: "Original split classification" },
    );
    const reviewedCategory = await insertWithShortcode(
      ctx.db,
      "spendingCategory",
      { name: "Reviewed split classification" },
    );
    const vendor = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic split vendor",
    });
    const purchase = await createPurchaseEventRecord(ctx.db, "purchase", {
      vendorId: vendor.id,
      date: "2026-09-01",
    });
    const original = await createPurchaseEventRecord(ctx.db, "expense", {
      name: "Unitemized fixture charge",
      cost: 6000n,
      date: "2026-09-01",
      purchaseId: purchase.id,
      spendingCategoryId: originalCategory.id,
      lineBasis: "allocation",
      lineKind: "principal",
      economicRole: "vendor",
      costType: "materials",
      trade: "other",
    });
    return { originalCategory, reviewedCategory, purchase, original };
  }
  it("atomically preserves omitted intent, resets null, and stores only explicitly reviewed categories", async () => {
    const { originalCategory, reviewedCategory, purchase, original } =
      await fixture();
    // The split removes the original itself before its cascade; a scope that
    // read the original is dirtied by that removal.
    const originalReader = await dependentScope(
      ctx.db,
      "transferPair",
      rowKey("Expense", original.id),
    );
    await splitExpense(
      ctx.db,
      splitExpenseInput.parse({
        expenseId: original.shortcode,
        parts: [
          {
            name: "Kept override",
            cost: 10,
            lineKind: "principal",
            costType: "materials",
            trade: "other",
          },
          {
            name: "Inherited classification",
            cost: 20,
            lineKind: "principal",
            costType: "materials",
            trade: "other",
            spendingCategoryId: null,
          },
          {
            name: "Reviewed override",
            cost: 30,
            lineKind: "principal",
            costType: "services",
            trade: "other",
            spendingCategoryId: reviewedCategory.shortcode,
          },
        ],
      }),
      ctx.actor,
    );
    const rows = await getDb(ctx.db)
      .select({
        name: expense.name,
        cost: expenseCostDollarsSql(),
        category: expense.spendingCategoryId,
        basis: expense.lineBasis,
      })
      .from(expense)
      .where(and(eq(expense.purchaseId, purchase.id), notDeleted(expense)))
      .orderBy(expense.cost);
    expect(rows).toEqual([
      {
        name: "Kept override",
        cost: 10,
        category: originalCategory.id,
        basis: "allocation",
      },
      {
        name: "Inherited classification",
        cost: 20,
        category: null,
        basis: "allocation",
      },
      {
        name: "Reviewed override",
        cost: 30,
        category: reviewedCategory.id,
        basis: "allocation",
      },
    ]);
    expect(rows.reduce((sum, row) => sum + (row.cost ?? 0), 0)).toBe(60);
    expect(
      (
        await getRelationalDb(ctx.db).query.expense.findFirst({
          where: {
            RAW: (table: PgTable) =>
              relationalSql(table, eq(expense.id, original.id)),
          },
        })
      )?.deletedAt,
    ).not.toBeNull();
    expect(await originalReader.dirty()).toBe(true);
  });
  it("refuses a Product on an unitemized allocation before retiring the source", async () => {
    const { original, purchase } = await fixture();
    const product = await insertWithShortcode(ctx.db, "product", {
      name: "Synthetic split product",
      brandId: await findOrCreateVendor(ctx.db, "Synthetic fixture"),
    });
    await expect(
      splitExpense(
        ctx.db,
        splitExpenseInput.parse({
          expenseId: original.shortcode,
          parts: [
            {
              name: "Unsupported allocation Product",
              cost: 30,
              lineKind: "principal",
              costType: "materials",
              trade: "other",
              productId: product.shortcode,
            },
            {
              name: "Other allocation",
              cost: 30,
              lineKind: "principal",
              costType: "services",
              trade: "other",
            },
          ],
        }),
        ctx.actor,
      ),
    ).rejects.toMatchObject({ reason: "CLASSIFICATION_POLICY_REFUSED" });
    const live = await getDb(ctx.db)
      .select({ id: expense.id, cost: expenseCostDollarsSql() })
      .from(expense)
      .where(and(eq(expense.purchaseId, purchase.id), notDeleted(expense)));
    expect(live).toEqual([{ id: original.id, cost: 60 }]);
  });
});

describe("recomputeRecipesForPriceAffectedProducts", () => {
  const ctx = withTestDb();
  let backgroundQueue: ReturnType<typeof captureBackgroundQueue>;
  beforeEach(() => {
    backgroundQueue = captureBackgroundQueue();
  });
  afterEach(() => backgroundQueue.restore());

  it("dispatches once for the unique linked ingredients", async () => {
    const ingredient = await createIngredientFixture(
      ctx.db,
      { name: "Costed ingredient", aliases: [] },
      ctx.actor,
    );
    const linked = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ ingredientId: ingredient.id }),
      ctx.actor,
    );
    const unlinked = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Non-food product" }),
      ctx.actor,
    );
    const recipe = await createRecipeFixture(
      ctx.db,
      makeRecipeInput({
        name: "Expense-priced recipe",
        sections: [
          {
            instructions: [{ instruction: "Mix" }],
            ingredients: [ingredientRef(ingredient.id)],
          },
        ],
      }),
      ctx.actor,
    );
    const service = createTestRequestContext(ctx.db, {
      auth: { userId: ctx.actor.userId },
    }).services.recipeCosting;

    await drainDerivedRefreshFrontier(ctx.db);
    await service.recomputeQueued([recipe.entityId]);
    await drainRecipeRefreshJobs(ctx.db, service);
    expect(await selectStaleRecipeIds(ctx.db, [recipe.entityId])).toEqual([]);
    await recomputeRecipesForPriceAffectedProducts(
      ctx.db,
      service,
      [linked.entityId, linked.entityId, unlinked.entityId],
      "expense.test",
    );

    await drainDerivedRefreshFrontier(ctx.db);
    await drainRecipeRefreshJobs(ctx.db, service);
    expect(await selectStaleRecipeIds(ctx.db, [recipe.entityId])).toEqual([]);
  });
});
