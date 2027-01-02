import type {
  ExpenseId,
  ProductCategoryId,
  ProjectId,
} from "@cubby/schemas/identifiers";
import type { ParseableSchema } from "@cubby/schemas/parseable-schema";
import { productCategoryFeature } from "@cubby/schemas/product-category-fields";
import { moneyToMinor } from "@cubby/schemas/values/money";
import { and, eq, inArray, sql } from "drizzle-orm";
import { insertSettlementTransaction } from "tooling/test/settlement-fixtures";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";
import { z } from "zod";

import { effectiveExpenseProjectSql } from "~/domains/expense/server/repo/expense-inheritance";
import { refreshExpenseShares } from "~/domains/expense/server/repo/expense-share-store";
import {
  loadExpenseAllocations,
  loadExpenseAllocationsLive,
} from "~/domains/household-contribution/server/repo/allocation";
import { expenseAllocationSeedsSql } from "~/domains/household-contribution/server/repo/allocation-seeds";
import {
  checkDirtyExpenseContributions,
  refreshExpenseContributions,
} from "~/domains/household-contribution/server/repo/expense-contribution-store";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { derivedWriteOpSchema } from "~/server/db/derived-write-schema";
import { getDb, unwrapDb } from "~/server/db/helpers/core";
import { uuidArrayParam } from "~/server/db/helpers/query";
import {
  entityIdentity,
  expense,
  expenseAttribution,
  project,
} from "~/server/db/schema";
import { drainStoredDerived } from "~/server/testing/background-queue";
import { insertEntityFixtures } from "~/server/testing/repo.fixtures";

const DATE = "2026-06-20";

const planNodeSchema: ParseableSchema<{
  "Node Type": string;
  "Relation Name"?: string;
  "Actual Loops"?: number;
  Plans?: Array<z.infer<typeof planNodeSchema>>;
}> = z.object({
  "Node Type": z.string(),
  "Relation Name": z.string().optional(),
  "Actual Loops": z.number().optional(),
  get Plans() {
    return z.array(planNodeSchema).optional();
  },
});

const explainPlanSchema = z.array(
  z.object({ "QUERY PLAN": z.array(z.object({ Plan: planNodeSchema })) }),
);

describe("expense-contribution-store diff-upsert and hoisted allocation-seeds parity", () => {
  const ctx = withTestDb("mcp");

  const readContributionStamps = async (expenseIds: readonly ExpenseId[]) => {
    const result = await unwrapDb(ctx.db).execute<{
      expenseId: string;
      role: string;
      allocationKey: string;
      xmin: string;
      updatedAt: string;
      amountCents: string;
      weight: string;
      projectId: string | null;
      basis: string;
    }>(sql`
      SELECT
        "expenseId"::text AS "expenseId",
        role,
        "allocationKey",
        xmin::text AS xmin,
        "updatedAt"::text AS "updatedAt",
        "amountCents"::text AS "amountCents",
        weight::text AS weight,
        "projectId"::text AS "projectId",
        basis
      FROM "ExpenseContribution"
      WHERE "expenseId" = ANY(${uuidArrayParam(expenseIds)})
      ORDER BY "expenseId", role, "allocationKey"
    `);
    return result.rows;
  };

  it("is a true no-op on identical re-refresh and only rewrites changed contribution rows", async () => {
    const db = ctx.db;
    const q = getDb(db);

    const alpha = await insertWithShortcode(db, "ledgerParty", {
      name: "Synthetic Member Alpha",
      kind: "member",
    });
    const beta = await insertWithShortcode(db, "ledgerParty", {
      name: "Synthetic Member Beta",
      kind: "member",
    });
    const account = await insertWithShortcode(db, "financialAccount", {
      name: "Synthetic Card Alpha",
      identity: { kind: "cash" },
      ledgerPartyId: alpha.id,
    });
    const vendor = await insertWithShortcode(db, "vendor", {
      name: "Synthetic General Store",
    });
    const proj = await insertWithShortcode(db, "project", {
      name: "Synthetic Workshop",
      defaultTrade: "building",
    });

    const purchaseRow = await insertWithShortcode(db, "purchase", {
      vendorId: vendor.id,
      date: DATE,
      statedTotal: moneyToMinor(100),
      defaultProjectId: proj.id,
    });
    const itemA = await insertWithShortcode(db, "expense", {
      purchaseId: purchaseRow.id,
      name: "Synthetic Bench",
      date: DATE,
      cost: moneyToMinor(60),
      costType: "materials",
      lineKind: "principal",
      future: false,
    });
    const itemB = await insertWithShortcode(db, "expense", {
      purchaseId: purchaseRow.id,
      name: "Synthetic Vise",
      date: DATE,
      cost: moneyToMinor(40),
      costType: "materials",
      lineKind: "principal",
      future: false,
    });

    await insertSettlementTransaction(db, {
      accountId: account.id,
      purchaseId: purchaseRow.id,
      kind: "purchase",
      status: "posted",
      amount: 100,
      transactionDate: DATE,
      postedDate: DATE,
    });

    await q.insert(expenseAttribution).values([
      {
        expenseId: itemA.id,
        role: "beneficiary",
        ledgerPartyId: alpha.id,
        weight: 70,
      },
      {
        expenseId: itemA.id,
        role: "beneficiary",
        ledgerPartyId: beta.id,
        weight: 30,
      },
    ]);

    const ids: ExpenseId[] = [itemA.id, itemB.id];
    await drainStoredDerived(db);
    await refreshExpenseContributions(db, ids);

    const firstPass = await readContributionStamps(ids);
    expect(firstPass.length).toBeGreaterThanOrEqual(5);

    // Identical re-refresh must leave xmin & updatedAt unchanged on every single row.
    await refreshExpenseContributions(db, ids);
    const secondPass = await readContributionStamps(ids);
    expect(secondPass).toEqual(firstPass);

    // Update itemA's beneficiary weights (70/30 -> 60/40).
    // Funder rows and itemB rows must remain completely untouched (same xmin & updatedAt).
    await q
      .update(expenseAttribution)
      .set({ weight: 60 })
      .where(
        and(
          eq(expenseAttribution.expenseId, itemA.id),
          eq(expenseAttribution.ledgerPartyId, alpha.id),
        ),
      );
    await q
      .update(expenseAttribution)
      .set({ weight: 40 })
      .where(
        and(
          eq(expenseAttribution.expenseId, itemA.id),
          eq(expenseAttribution.ledgerPartyId, beta.id),
        ),
      );

    await refreshExpenseContributions(db, [itemA.id]);
    const thirdPass = await readContributionStamps(ids);

    const byKey = (rows: typeof firstPass) =>
      new Map(
        rows.map((r) => [`${r.expenseId}:${r.role}:${r.allocationKey}`, r]),
      );
    const before = byKey(firstPass);
    const after = byKey(thirdPass);

    const changedBefore = [...before.entries()].filter(
      ([, row]) => row.expenseId === itemA.id && row.role === "beneficiary",
    );
    const unchangedBefore = [...before.entries()].filter(
      ([, row]) => !(row.expenseId === itemA.id && row.role === "beneficiary"),
    );
    expect(changedBefore).toHaveLength(2);
    expect(unchangedBefore.length).toBeGreaterThanOrEqual(3);
    for (const [key, priorRow] of changedBefore) {
      expect(after.get(key)?.xmin).not.toBe(priorRow.xmin);
    }
    for (const [key, priorRow] of unchangedBefore) {
      expect(after.get(key)).toEqual(priorRow);
    }

    await drainStoredDerived(db);
    expect(await loadExpenseAllocations(db, { expenseIds: ids })).toEqual(
      await loadExpenseAllocationsLive(db, { expenseIds: ids }),
    );
  });

  it("handles zero-output deletions, allocationKey swaps, soft-deleted siblings, and exhaustive passes", async () => {
    const db = ctx.db;
    const q = getDb(db);

    const alpha = await insertWithShortcode(db, "ledgerParty", {
      name: "Synthetic Swap Alpha",
      kind: "member",
    });
    const beta = await insertWithShortcode(db, "ledgerParty", {
      name: "Synthetic Swap Beta",
      kind: "member",
    });
    const vendor = await insertWithShortcode(db, "vendor", {
      name: "Synthetic Swap Vendor",
    });
    const purchaseRow = await insertWithShortcode(db, "purchase", {
      vendorId: vendor.id,
      date: DATE,
      statedTotal: moneyToMinor(90),
    });

    const itemA = await insertWithShortcode(db, "expense", {
      purchaseId: purchaseRow.id,
      name: "Synthetic Line A",
      date: DATE,
      cost: moneyToMinor(30),
      costType: "materials",
      lineKind: "principal",
      future: false,
    });
    const itemB = await insertWithShortcode(db, "expense", {
      purchaseId: purchaseRow.id,
      name: "Synthetic Line B",
      date: DATE,
      cost: moneyToMinor(30),
      costType: "materials",
      lineKind: "principal",
      future: false,
    });
    const itemC = await insertWithShortcode(db, "expense", {
      purchaseId: purchaseRow.id,
      name: "Synthetic Line C",
      date: DATE,
      cost: moneyToMinor(30),
      costType: "materials",
      lineKind: "principal",
      future: false,
    });

    await q.insert(expenseAttribution).values({
      expenseId: itemA.id,
      role: "beneficiary",
      ledgerPartyId: alpha.id,
      weight: 1,
    });

    const allIds: ExpenseId[] = [itemA.id, itemB.id, itemC.id];
    await drainStoredDerived(db);
    await refreshExpenseContributions(db, allIds);
    const initialStamps = await readContributionStamps(allIds);

    // 1. Swap itemA beneficiary from alpha -> beta: old allocationKey deleted, new inserted.
    await q
      .update(expenseAttribution)
      .set({ ledgerPartyId: beta.id })
      .where(eq(expenseAttribution.expenseId, itemA.id));
    await refreshExpenseContributions(db, [itemA.id]);
    const itemABeneficiaries = (
      await readContributionStamps([itemA.id])
    ).filter((r) => r.role === "beneficiary");
    expect(itemABeneficiaries.map((r) => r.allocationKey)).toEqual([
      beta.shortcode,
    ]);

    // 2. Make itemA unpriced (cost = null) -> zero-output deletion clears all its rows.
    await q.update(expense).set({ cost: null }).where(eq(expense.id, itemA.id));
    await refreshExpenseContributions(db, [itemA.id]);
    expect(await readContributionStamps([itemA.id])).toEqual([]);

    // 3. Soft-delete itemB, then run exhaustivePass naming ONLY itemC:
    //    - soft-deleted sibling itemB must have its rows cleared,
    //    - live itemC (unchanged) keeps its exact prior xmin and updatedAt.
    const itemCBefore = initialStamps.filter((r) => r.expenseId === itemC.id);
    const deletedAt = new Date();
    await q
      .update(expense)
      .set({ deletedAt })
      .where(inArray(expense.id, [itemB.id]));
    await q
      .update(entityIdentity)
      .set({ deletedAt })
      .where(inArray(entityIdentity.id, [itemB.id]));

    await refreshExpenseContributions(db, [itemC.id], { exhaustivePass: true });
    expect(await readContributionStamps([itemB.id])).toEqual([]);
    expect(await readContributionStamps([itemC.id])).toEqual(itemCBefore);
  });

  it("hoists ProductCategory food-subtree and Project resolution in allocation-seeds with exact parity", async () => {
    const db = ctx.db;
    const q = getDb(db);

    const [householdProject] = await insertEntityFixtures(
      db,
      project,
      "project",
      [{ shortcode: "PRJ-HSHD", name: "Synthetic Household Seeds" }],
    );
    if (!householdProject) {
      throw new Error("Expected household project fixture");
    }
    const parentProj = await insertWithShortcode(db, "project", {
      name: "Synthetic Yard",
      defaultTrade: "building",
    });
    const childProj = await insertWithShortcode(db, "project", {
      name: "Synthetic Greenhouse",
      parentProjectId: parentProj.id,
      defaultTrade: "building",
    });
    const deletedProj = await insertWithShortcode(db, "project", {
      name: "Synthetic Archived Project",
      defaultTrade: "building",
    });
    await q
      .update(project)
      .set({ deletedAt: new Date() })
      .where(eq(project.id, deletedProj.id));

    const foodRootRow = (
      await unwrapDb(db).execute<{ id: ProductCategoryId }>(
        sql`SELECT id FROM "ProductCategory" WHERE feature = ${productCategoryFeature.enum.food} AND "deletedAt" IS NULL LIMIT 1`,
      )
    ).rows[0];
    if (!foodRootRow) {
      throw new Error("Expected seeded food ProductCategory");
    }
    const produce = await insertWithShortcode(db, "productCategory", {
      name: "Synthetic Produce",
      parentId: foodRootRow.id,
    });
    const apples = await insertWithShortcode(db, "productCategory", {
      name: "Synthetic Apples",
      parentId: produce.id,
    });
    const nonFoodOverrideRow = (
      await unwrapDb(db).execute<{ id: ProductCategoryId }>(
        sql`SELECT id FROM "ProductCategory" WHERE feature IS NOT NULL AND feature <> ${productCategoryFeature.enum.food} AND "deletedAt" IS NULL LIMIT 1`,
      )
    ).rows[0];
    if (!nonFoodOverrideRow) {
      throw new Error("Expected seeded non-food ProductCategory");
    }
    await unwrapDb(db).execute(
      sql`UPDATE "ProductCategory" SET "parentId" = ${foodRootRow.id} WHERE id = ${nonFoodOverrideRow.id}`,
    );
    const nonFoodChild = await insertWithShortcode(db, "productCategory", {
      name: "Synthetic Non-Food Child",
      parentId: nonFoodOverrideRow.id,
    });

    const brand = await insertWithShortcode(db, "vendor", {
      name: "Synthetic Orchard",
    });
    const vendor = await insertWithShortcode(db, "vendor", {
      name: "Synthetic Grocer",
    });
    const appleProduct = await insertWithShortcode(db, "product", {
      name: "Synthetic Honeycrisp",
      brandId: brand.id,
      categoryId: apples.id,
    });
    const nonFoodProduct = await insertWithShortcode(db, "product", {
      name: "Synthetic Basket",
      brandId: brand.id,
      categoryId: nonFoodChild.id,
    });

    const foodPurchase = await insertWithShortcode(db, "purchase", {
      vendorId: vendor.id,
      date: DATE,
      statedTotal: moneyToMinor(45),
    });
    const nestedFoodLine = await insertWithShortcode(db, "expense", {
      purchaseId: foodPurchase.id,
      productId: appleProduct.id,
      projectId: deletedProj.id,
      name: "Synthetic Apples Bag",
      date: DATE,
      cost: moneyToMinor(20),
      costType: "materials",
      lineKind: "principal",
      future: false,
    });
    const nonFoodLine = await insertWithShortcode(db, "expense", {
      purchaseId: foodPurchase.id,
      productId: nonFoodProduct.id,
      name: "Synthetic Basket Line",
      date: DATE,
      cost: moneyToMinor(20),
      costType: "materials",
      lineKind: "principal",
      future: false,
    });
    const adjustmentLine = await insertWithShortcode(db, "expense", {
      purchaseId: foodPurchase.id,
      name: "Synthetic Delivery Fee",
      date: DATE,
      cost: moneyToMinor(5),
      costType: "materials",
      lineKind: "shipping",
      future: false,
    });

    const projPurchase = await insertWithShortcode(db, "purchase", {
      vendorId: vendor.id,
      date: DATE,
      defaultProjectId: childProj.id,
      statedTotal: moneyToMinor(50),
    });
    const inheritedProjLine = await insertWithShortcode(db, "expense", {
      purchaseId: projPurchase.id,
      productId: appleProduct.id,
      // Explicit purchase default beats food fallback.
      name: "Synthetic Greenhouse Soil",
      date: DATE,
      cost: moneyToMinor(50),
      costType: "materials",
      lineKind: "principal",
      future: false,
    });

    const ids: ExpenseId[] = [
      nestedFoodLine.id,
      nonFoodLine.id,
      adjustmentLine.id,
      inheritedProjLine.id,
    ];

    await drainStoredDerived(db);
    await refreshExpenseShares(db, ids);
    await refreshExpenseContributions(db, ids);

    // 1. Compare projectId resolved by hoisted allocation-seeds against canonical effectiveExpenseProjectSql.
    const canonical = await unwrapDb(db).execute<{
      id: string;
      projectId: string | null;
    }>(sql`
      SELECT e.id::text AS id, ${effectiveExpenseProjectSql("e")}::text AS "projectId"
      FROM "Expense" e
      WHERE e.id = ANY(${uuidArrayParam(ids)})
    `);
    const canonicalByExpense = new Map(
      canonical.rows.map((r) => [r.id, r.projectId]),
    );
    expect(canonicalByExpense.get(nestedFoodLine.id)).toBe(householdProject.id);
    expect(canonicalByExpense.get(nonFoodLine.id)).toBeNull();
    expect(canonicalByExpense.get(adjustmentLine.id)).toBeNull();
    expect(canonicalByExpense.get(inheritedProjLine.id)).toBe(childProj.id);

    const [storedAll, liveAll] = await Promise.all([
      loadExpenseAllocations(db, { expenseIds: ids }),
      loadExpenseAllocationsLive(db, { expenseIds: ids }),
    ]);
    expect(storedAll).toEqual(liveAll);
    for (const row of liveAll) {
      expect(row.projectId).toBe(canonicalByExpense.get(row.expenseId));
    }

    // 2. Project-scoped stored vs live parity across nested Project hierarchy.
    const scopedIds: ProjectId[] = [
      parentProj.id,
      childProj.id,
      householdProject.id,
    ];
    const [storedScoped, liveScoped] = await Promise.all([
      loadExpenseAllocations(db, { expenseIds: ids, projectIds: scopedIds }),
      loadExpenseAllocationsLive(db, {
        expenseIds: ids,
        projectIds: scopedIds,
      }),
    ]);
    expect(storedScoped).toEqual(liveScoped);

    // 3. EXPLAIN ANALYZE on allocation-seeds must NOT scan ProductCategory or Project once per row.
    await unwrapDb(db).execute(
      sql`ANALYZE "Expense", "Purchase", "Product", "ProductCategory", "Project"`,
    );
    const explain = explainPlanSchema.parse(
      await unwrapDb(db).execute(
        sql`EXPLAIN (ANALYZE, FORMAT JSON) ${expenseAllocationSeedsSql({ expenseIds: ids, includeFuture: true })} SELECT * FROM seeded`,
        "objects",
      ),
    );
    let productCatNodes = 0;
    let projectNodes = 0;
    let maxProductCatLoops = 0;
    let maxProjectLoops = 0;
    const visit = (node: z.infer<typeof planNodeSchema>) => {
      if (node["Relation Name"] === "ProductCategory") {
        productCatNodes += 1;
        maxProductCatLoops = Math.max(
          maxProductCatLoops,
          node["Actual Loops"] ?? 0,
        );
      }
      if (node["Relation Name"] === "Project") {
        projectNodes += 1;
        maxProjectLoops = Math.max(maxProjectLoops, node["Actual Loops"] ?? 0);
      }
      node.Plans?.forEach(visit);
    };
    visit(explain[0]!["QUERY PLAN"][0]!.Plan);
    expect(productCatNodes).toBeGreaterThan(0);
    expect(projectNodes).toBeGreaterThan(0);
    expect(maxProductCatLoops).toBeLessThanOrEqual(2);
    expect(maxProjectLoops).toBeLessThanOrEqual(1);
  });

  it("matches live allocations to the cent across refunds, splits, soft-deleted siblings, future lines, and unsettled purchaser lookups", async () => {
    const db = ctx.db;
    const q = getDb(db);

    const alpha = await insertWithShortcode(db, "ledgerParty", {
      name: "Synthetic Parity Alpha",
      kind: "member",
    });
    const beta = await insertWithShortcode(db, "ledgerParty", {
      name: "Synthetic Parity Beta",
      kind: "member",
    });
    const accountAlpha = await insertWithShortcode(db, "financialAccount", {
      name: "Synthetic Account Alpha",
      identity: { kind: "cash" },
      ledgerPartyId: alpha.id,
    });
    const accountBeta = await insertWithShortcode(db, "financialAccount", {
      name: "Synthetic Account Beta",
      identity: { kind: "cash" },
      ledgerPartyId: beta.id,
    });
    const vendor = await insertWithShortcode(db, "vendor", {
      name: "Synthetic Parity Merchant",
    });

    // 1. Settled split purchase with a refund + a soft-deleted sibling.
    const settledPurchase = await insertWithShortcode(db, "purchase", {
      vendorId: vendor.id,
      date: DATE,
      statedTotal: moneyToMinor(75),
    });
    const mainItem = await insertWithShortcode(db, "expense", {
      purchaseId: settledPurchase.id,
      name: "Synthetic Main Item",
      date: DATE,
      cost: moneyToMinor(100),
      costType: "materials",
      lineKind: "principal",
      future: false,
    });
    const refundItem = await insertWithShortcode(db, "expense", {
      purchaseId: settledPurchase.id,
      name: "Synthetic Refund Item",
      date: DATE,
      cost: moneyToMinor(-25),
      costType: "materials",
      lineKind: "principal",
      future: false,
    });
    const deletedSibling = await insertWithShortcode(db, "expense", {
      purchaseId: settledPurchase.id,
      name: "Synthetic Deleted Sibling",
      date: DATE,
      cost: moneyToMinor(10),
      costType: "materials",
      lineKind: "principal",
      future: false,
    });
    await insertSettlementTransaction(db, {
      accountId: accountAlpha.id,
      purchaseId: settledPurchase.id,
      kind: "purchase",
      status: "posted",
      amount: 60,
      transactionDate: DATE,
      postedDate: DATE,
    });
    await insertSettlementTransaction(db, {
      accountId: accountBeta.id,
      purchaseId: settledPurchase.id,
      kind: "purchase",
      status: "posted",
      amount: 40,
      transactionDate: DATE,
      postedDate: DATE,
    });
    await insertSettlementTransaction(db, {
      accountId: accountBeta.id,
      purchaseId: settledPurchase.id,
      kind: "refund",
      status: "posted",
      amount: -25,
      transactionDate: DATE,
      postedDate: DATE,
    });
    await q.insert(expenseAttribution).values([
      {
        expenseId: mainItem.id,
        role: "beneficiary",
        ledgerPartyId: alpha.id,
        weight: 2,
      },
      {
        expenseId: mainItem.id,
        role: "beneficiary",
        ledgerPartyId: beta.id,
        weight: 1,
      },
    ]);

    // 2. Unsettled purchase with purchaserOverrideId (exercises purchaser_needed_purchases) + future expense.
    const unsettledPurchase = await insertWithShortcode(db, "purchase", {
      vendorId: vendor.id,
      date: DATE,
      statedTotal: moneyToMinor(55),
      purchaserOverrideId: alpha.id,
    });
    const unsettledItem = await insertWithShortcode(db, "expense", {
      purchaseId: unsettledPurchase.id,
      name: "Synthetic Unsettled Item",
      date: DATE,
      cost: moneyToMinor(35),
      costType: "materials",
      lineKind: "principal",
      future: false,
    });
    const futureItem = await insertWithShortcode(db, "expense", {
      purchaseId: unsettledPurchase.id,
      name: "Synthetic Future Item",
      date: "2026-11-15",
      cost: moneyToMinor(20),
      costType: "materials",
      lineKind: "principal",
      future: true,
    });

    // Soft-delete the sibling before running a scoped refresh naming ONLY the deleted sibling + unsettledItem.
    const deletedAt = new Date();
    await q
      .update(expense)
      .set({ deletedAt })
      .where(eq(expense.id, deletedSibling.id));
    await q
      .update(entityIdentity)
      .set({ deletedAt })
      .where(eq(entityIdentity.id, deletedSibling.id));

    await drainStoredDerived(db);
    // Naming only deletedSibling + unsettledItem must still refresh live siblings on both purchases.
    await refreshExpenseContributions(db, [
      deletedSibling.id,
      unsettledItem.id,
    ]);

    const allIds: ExpenseId[] = [
      mainItem.id,
      refundItem.id,
      deletedSibling.id,
      unsettledItem.id,
      futureItem.id,
    ];
    const [stored, live] = await Promise.all([
      loadExpenseAllocations(db, { expenseIds: allIds, includeFuture: true }),
      loadExpenseAllocationsLive(db, {
        expenseIds: allIds,
        includeFuture: true,
      }),
    ]);
    expect(stored).toEqual(live);
    // Deleted sibling produces no contribution rows.
    expect(stored.filter((r) => r.expenseId === deletedSibling.id)).toEqual([]);
    // Refund pairs 1-to-1 to beta's -$25 refund allocation.
    expect(
      stored.filter(
        (r) => r.expenseId === refundItem.id && r.role === "funder",
      ),
    ).toEqual([
      expect.objectContaining({
        ledgerPartyId: beta.id,
        cents: -2500n,
      }),
    ]);
    // Unsettled purchase still resolves beneficiary from purchaserOverrideId (alpha).
    expect(
      stored.filter(
        (r) => r.expenseId === unsettledItem.id && r.role === "beneficiary",
      ),
    ).toEqual([
      expect.objectContaining({
        ledgerPartyId: alpha.id,
        basis: "derived_from_purchaser",
        cents: 3500n,
      }),
    ]);
    // Future expense keeps not_yet_paid funder basis.
    expect(
      stored.filter(
        (r) => r.expenseId === futureItem.id && r.role === "funder",
      ),
    ).toEqual([
      expect.objectContaining({
        basis: "not_yet_paid",
        cents: 2000n,
      }),
    ]);
  });

  it("ignores malformed non-UUID previous values in DerivedDirtyTarget without throwing", async () => {
    const db = ctx.db;
    const item = await insertWithShortcode(db, "expense", {
      name: "Synthetic Guarded UUID Item",
      date: DATE,
      cost: moneyToMinor(15),
      costType: "materials",
      lineKind: "principal",
      future: false,
    });
    await refreshExpenseContributions(db, [item.id]);
    await drainStoredDerived(db);

    const syntheticDirtyId = crypto.randomUUID();
    const updateOp = derivedWriteOpSchema.enum.update;
    await unwrapDb(db).execute(sql`
      INSERT INTO "DerivedDirtyTarget" (compute, "entityId", op, previous)
      VALUES
        ('table:ExpenseAttribution', ${syntheticDirtyId}::uuid, ${updateOp}, '{"expenseId": ["not-a-uuid", ""]}'::jsonb),
        ('table:Expense', ${syntheticDirtyId}::uuid, ${updateOp}, '{"purchaseId": ["malformed"]}'::jsonb),
        ('table:FinancialTransactionAllocation', ${syntheticDirtyId}::uuid, ${updateOp}, '{"purchaseId": ["bad-id"]}'::jsonb),
        ('table:SourceOrderObservation', ${syntheticDirtyId}::uuid, ${updateOp}, '{"purchaseId": ["bad-id"]}'::jsonb),
        ('table:ImportSourceOrder', ${syntheticDirtyId}::uuid, ${updateOp}, '{"purchaseId": ["bad-id"]}'::jsonb)
    `);

    await expect(
      checkDirtyExpenseContributions(db, {
        expenseIds: [item.id],
        includeFuture: true,
      }),
    ).resolves.toEqual({ isBroad: false, dirtyIds: [] });
  });
});
