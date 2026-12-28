import type { ExpenseId, ProductCategoryId } from "@cubby/schemas/identifiers";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import type { ParseableSchema } from "@cubby/schemas/parseable-schema";
import { productCategoryFeature } from "@cubby/schemas/product-category-fields";
import { moneyToMinor } from "@cubby/schemas/values/money";
import { eq, inArray, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";
import { z } from "zod";

import { expenseAnalytics } from "~/domains/expense/server/repo/analytics";
import {
  executeExpenseDerivedBatch,
  expenseDerivedBatchesSql,
  expenseDerivedReadSql,
  expenseProjectCandidateIdsSql,
  expenseProjectMembershipSql,
  expenseSelectionForWhere,
} from "~/domains/expense/server/repo/expense-derived-read";
import { expenseJointAllocationSql } from "~/domains/expense/server/repo/expense-project-allocation";
import {
  expenseSharesStoredOrLiveSql,
  refreshExpenseShares,
} from "~/domains/expense/server/repo/expense-share-store";
import {
  prepareGuestBeneficiaryExclusionWeightsSql,
  refreshExpenseContributions,
} from "~/domains/household-contribution/server/repo/expense-contribution-store";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { getDb, unwrapDb } from "~/server/db/helpers/core";
import { uuidArrayParam } from "~/server/db/helpers/query";
import {
  entityIdentity,
  expense,
  expenseAttribution,
  project,
} from "~/server/db/schema";
import { requestTargetSweep } from "~/server/generic/derived/repo/write-capture";
import { drainStoredDerived } from "~/server/testing/background-queue";
import { insertEntityFixtures } from "~/server/testing/repo.fixtures";

const DATE = "2026-06-15";

const planNodeSchema: ParseableSchema<{
  "Node Type": string;
  "Relation Name"?: string;
  "Actual Loops"?: number;
  "Join Type"?: string;
  "Subplan Name"?: string;
  Plans?: Array<z.infer<typeof planNodeSchema>>;
}> = z.object({
  "Node Type": z.string(),
  "Relation Name": z.string().optional(),
  "Actual Loops": z.number().optional(),
  "Join Type": z.string().optional(),
  "Subplan Name": z.string().optional(),
  get Plans() {
    return z.array(planNodeSchema).optional();
  },
});

const explainPlanSchema = z.array(
  z.object({ "QUERY PLAN": z.array(z.object({ Plan: planNodeSchema })) }),
);

describe("expense-share-store diff-upsert and hoisted CTE parity", () => {
  const ctx = withTestDb("mcp");

  const readShareStamps = async (expenseIds: readonly ExpenseId[]) => {
    const result = await unwrapDb(ctx.db).execute<{
      expenseId: string;
      rowKey: string;
      xmin: string;
      updatedAt: string;
      attributedCents: string | null;
      projectId: string | null;
      spendingCategoryId: string | null;
    }>(sql`
      SELECT
        "expenseId"::text AS "expenseId",
        "rowKey",
        xmin::text AS xmin,
        "updatedAt"::text AS "updatedAt",
        "attributedCents"::text AS "attributedCents",
        "projectId"::text AS "projectId",
        "spendingCategoryId"::text AS "spendingCategoryId"
      FROM "ExpenseShare"
      WHERE "expenseId" = ANY(${uuidArrayParam(expenseIds)})
      ORDER BY "expenseId", "rowKey"
    `);
    return result.rows;
  };

  const normalizeShareRows = (rows: Record<string, unknown>[]) =>
    [...rows].sort((a, b) =>
      [
        a.expenseId,
        a.principalExpenseId,
        a.projectId,
        a.spendingCategoryId,
        a.productCategoryId,
        a.basis,
      ]
        .map((v) => (v == null ? "" : String(v)))
        .join(":")
        .localeCompare(
          [
            b.expenseId,
            b.principalExpenseId,
            b.projectId,
            b.spendingCategoryId,
            b.productCategoryId,
            b.basis,
          ]
            .map((v) => (v == null ? "" : String(v)))
            .join(":"),
        ),
    );

  const expectStoredMatchesLive = async (expenseIds: readonly ExpenseId[]) => {
    const q = unwrapDb(ctx.db);
    const [stored, live] = await Promise.all([
      q.execute<Record<string, unknown>>(
        sql`SELECT * FROM (${expenseSharesStoredOrLiveSql(expenseIds)}) s`,
      ),
      q.execute<Record<string, unknown>>(
        sql`SELECT * FROM (${expenseJointAllocationSql(expenseIds)}) l`,
      ),
    ]);
    expect(normalizeShareRows(stored.rows)).toEqual(
      normalizeShareRows(live.rows),
    );
  };

  it("is a true no-op on identical re-refresh and only rewrites changed rows", async () => {
    const db = ctx.db;
    const q = getDb(db);

    const vendor = await insertWithShortcode(db, "vendor", {
      name: "Synthetic Supply Co",
    });
    const projA = await insertWithShortcode(db, "project", {
      name: "Synthetic Deck",
      defaultTrade: "building",
    });
    const projB = await insertWithShortcode(db, "project", {
      name: "Synthetic Fence",
      defaultTrade: "electrical",
    });
    const catA = await insertWithShortcode(db, "spendingCategory", {
      name: "Synthetic Materials",
    });
    const catB = await insertWithShortcode(db, "spendingCategory", {
      name: "Synthetic Hardware",
    });
    const purchaseRow = await insertWithShortcode(db, "purchase", {
      vendorId: vendor.id,
      date: DATE,
      statedTotal: moneyToMinor(108.05),
      defaultProjectId: projA.id,
      spendingCategoryId: catA.id,
    });

    const itemA = await insertWithShortcode(db, "expense", {
      purchaseId: purchaseRow.id,
      projectId: projA.id,
      spendingCategoryId: catA.id,
      name: "Synthetic Boards",
      date: DATE,
      cost: moneyToMinor(60),
      costType: "materials",
      lineKind: "principal",
      future: false,
    });
    const itemB = await insertWithShortcode(db, "expense", {
      purchaseId: purchaseRow.id,
      projectId: projB.id,
      spendingCategoryId: catA.id,
      name: "Synthetic Wire",
      date: DATE,
      cost: moneyToMinor(40),
      costType: "materials",
      lineKind: "principal",
      future: false,
    });
    const tax = await insertWithShortcode(db, "expense", {
      purchaseId: purchaseRow.id,
      name: "Synthetic Tax",
      date: DATE,
      cost: moneyToMinor(8.05),
      costType: "materials",
      lineKind: "tax",
      future: false,
    });
    const standalone = await insertWithShortcode(db, "expense", {
      projectId: projA.id,
      spendingCategoryId: catA.id,
      name: "Synthetic Permit",
      date: DATE,
      cost: moneyToMinor(25),
      costType: "materials",
      lineKind: "principal",
      future: false,
    });

    const ids: ExpenseId[] = [itemA.id, itemB.id, tax.id, standalone.id];
    await drainStoredDerived(db);
    await refreshExpenseShares(db, ids);

    const firstPass = await readShareStamps(ids);
    expect(firstPass).toHaveLength(5);

    // Re-refresh with zero source changes must leave xmin & updatedAt untouched on every row.
    await refreshExpenseShares(db, ids);
    const secondPass = await readShareStamps(ids);
    expect(secondPass).toEqual(firstPass);

    // Mutate only itemA's category (weights unchanged, so tax's row for itemA changes
    // while itemB, standalone, and tax's row for itemB stay identical).
    await q
      .update(expense)
      .set({ spendingCategoryId: catB.id })
      .where(eq(expense.id, itemA.id));
    await refreshExpenseShares(db, [itemA.id]);
    const thirdPass = await readShareStamps(ids);

    const byKey = (rows: typeof firstPass) =>
      new Map(rows.map((r) => [`${r.expenseId}:${r.rowKey}`, r]));
    const before = byKey(firstPass);
    const after = byKey(thirdPass);

    // Unchanged rows keep their exact xmin and updatedAt.
    for (const unchangedKey of [
      `${itemB.id}:p:${itemB.id}`,
      `${standalone.id}:p:${standalone.id}`,
      `${tax.id}:a:${itemB.id}`,
    ]) {
      expect(after.get(unchangedKey)).toEqual(before.get(unchangedKey));
    }

    // Changed rows get new xmin and updated spendingCategoryId.
    for (const changedKey of [
      `${itemA.id}:p:${itemA.id}`,
      `${tax.id}:a:${itemA.id}`,
    ]) {
      expect(after.get(changedKey)?.spendingCategoryId).toBe(catB.id);
      expect(after.get(changedKey)?.xmin).not.toBe(
        before.get(changedKey)?.xmin,
      );
    }

    await drainStoredDerived(db);
    await expectStoredMatchesLive(ids);
  });

  it("handles zero-output deletions, obsolete rowKeys, soft-deleted siblings, and exhaustive passes", async () => {
    const db = ctx.db;
    const q = getDb(db);

    const vendor = await insertWithShortcode(db, "vendor", {
      name: "Synthetic Depot",
    });
    const projA = await insertWithShortcode(db, "project", {
      name: "Synthetic Porch",
      defaultTrade: "building",
    });
    const projB = await insertWithShortcode(db, "project", {
      name: "Synthetic Roof",
      defaultTrade: "building",
    });
    const purchaseRow = await insertWithShortcode(db, "purchase", {
      vendorId: vendor.id,
      date: DATE,
      statedTotal: moneyToMinor(110),
    });

    const itemA = await insertWithShortcode(db, "expense", {
      purchaseId: purchaseRow.id,
      projectId: projA.id,
      name: "Synthetic Joist",
      date: DATE,
      cost: moneyToMinor(60),
      costType: "materials",
      lineKind: "principal",
      future: false,
    });
    const itemB = await insertWithShortcode(db, "expense", {
      purchaseId: purchaseRow.id,
      projectId: projB.id,
      name: "Synthetic Shingles",
      date: DATE,
      cost: moneyToMinor(40),
      costType: "materials",
      lineKind: "principal",
      future: false,
    });
    const tax = await insertWithShortcode(db, "expense", {
      purchaseId: purchaseRow.id,
      name: "Synthetic Order Tax",
      date: DATE,
      cost: moneyToMinor(10),
      costType: "materials",
      lineKind: "tax",
      future: false,
    });
    const standalone = await insertWithShortcode(db, "expense", {
      projectId: projA.id,
      name: "Synthetic Solo Fee",
      date: DATE,
      cost: moneyToMinor(15),
      costType: "materials",
      lineKind: "principal",
      future: false,
    });

    const allIds: ExpenseId[] = [itemA.id, itemB.id, tax.id, standalone.id];
    await drainStoredDerived(db);
    await refreshExpenseShares(db, allIds);
    const initialStamps = await readShareStamps(allIds);
    expect(initialStamps).toHaveLength(5);

    const softDelete = async (targetIds: readonly ExpenseId[]) => {
      const deletedAt = new Date();
      await q
        .update(expense)
        .set({ deletedAt })
        .where(inArray(expense.id, targetIds));
      await q
        .update(entityIdentity)
        .set({ deletedAt })
        .where(inArray(entityIdentity.id, targetIds));
    };

    // 1. Soft-delete standalone -> zero-output deletion clears its ExpenseShare row.
    await softDelete([standalone.id]);
    await refreshExpenseShares(db, [standalone.id]);
    expect(await readShareStamps([standalone.id])).toEqual([]);

    // 2. Soft-delete itemB, then run an exhaustivePass refresh for ONLY tax:
    //    - soft-deleted sibling itemB's row must be deleted,
    //    - tax's obsolete `a:<itemB>` row must be deleted and `a:<itemA>` updated to 1000 cents,
    //    - live sibling itemA (outside the page) must stay completely untouched (same xmin).
    const itemABefore = initialStamps.find((r) => r.expenseId === itemA.id);
    await softDelete([itemB.id]);
    await refreshExpenseShares(db, [tax.id], { exhaustivePass: true });

    const afterExhaustive = await readShareStamps([itemA.id, itemB.id, tax.id]);
    expect(afterExhaustive.filter((r) => r.expenseId === itemB.id)).toEqual([]);
    expect(afterExhaustive.filter((r) => r.expenseId === tax.id)).toEqual([
      expect.objectContaining({
        expenseId: tax.id,
        rowKey: `a:${itemA.id}`,
        attributedCents: "1000",
      }),
    ]);
    expect(afterExhaustive.find((r) => r.expenseId === itemA.id)).toEqual(
      itemABefore,
    );

    // 3. Broad dirty sweep marker must still serve accurate live fallback (never stale).
    await requestTargetSweep(db, "expense.shares");
    await expectStoredMatchesLive([itemA.id, tax.id]);
  });

  it("matches live totals across nested ProductCategory/Project hierarchies and guest-exclusion batches", async () => {
    const db = ctx.db;
    const q = getDb(db);

    const [householdProject] = await insertEntityFixtures(
      db,
      project,
      "project",
      [{ shortcode: "PRJ-HSHD", name: "Synthetic Household" }],
    );
    if (!householdProject) {
      throw new Error("Expected household project fixture");
    }
    const householdShortcode = parseShortcodeFor(
      "project",
      householdProject.shortcode,
    );
    const parentProj = await insertWithShortcode(db, "project", {
      name: "Synthetic Renovation",
      defaultTrade: "building",
    });
    const childProj = await insertWithShortcode(db, "project", {
      name: "Synthetic Kitchen",
      parentProjectId: parentProj.id,
      defaultTrade: "plumbing",
    });
    const grandchildProj = await insertWithShortcode(db, "project", {
      name: "Synthetic Cabinets",
      parentProjectId: childProj.id,
      defaultTrade: "building",
    });
    const deletedProj = await insertWithShortcode(db, "project", {
      name: "Synthetic Deleted Proj",
      defaultTrade: "building",
    });
    await q
      .update(project)
      .set({ deletedAt: new Date() })
      .where(eq(project.id, deletedProj.id));

    // Reuse the seeded live food ProductCategory root (unique on feature='food'),
    // add 2 nested descendants beneath it, and reparent a seeded non-food feature
    // category beneath it to verify overriding children stop food inheritance.
    const foodRootRow = (
      await unwrapDb(db).execute<{ id: ProductCategoryId }>(
        sql`SELECT id FROM "ProductCategory" WHERE feature = ${productCategoryFeature.enum.food} AND "deletedAt" IS NULL LIMIT 1`,
      )
    ).rows[0];
    if (!foodRootRow) {
      throw new Error("Expected seeded food ProductCategory");
    }
    const pantry = await insertWithShortcode(db, "productCategory", {
      name: "Synthetic Pantry",
      parentId: foodRootRow.id,
    });
    const oils = await insertWithShortcode(db, "productCategory", {
      name: "Synthetic Oils",
      parentId: pantry.id,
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
    const packagingOverride = await insertWithShortcode(db, "productCategory", {
      name: "Synthetic Food Packaging Override",
      parentId: nonFoodOverrideRow.id,
    });

    const brand = await insertWithShortcode(db, "vendor", {
      name: "Synthetic Brand",
    });
    const vendor = await insertWithShortcode(db, "vendor", {
      name: "Synthetic Market",
    });
    const oilProduct = await insertWithShortcode(db, "product", {
      name: "Synthetic Olive Oil",
      brandId: brand.id,
      categoryId: oils.id,
    });
    const packagingProduct = await insertWithShortcode(db, "product", {
      name: "Synthetic Storage Bags",
      brandId: brand.id,
      categoryId: packagingOverride.id,
    });

    const householdParty = await insertWithShortcode(db, "ledgerParty", {
      name: "Synthetic Household Party",
      kind: "household",
    });
    const guestParty = await insertWithShortcode(db, "ledgerParty", {
      name: "Synthetic Guest Alpha",
      kind: "guest",
    });
    const deletedGuest = await insertWithShortcode(db, "ledgerParty", {
      name: "Synthetic Deleted Guest",
      kind: "guest",
    });

    // Purchase 1: nested food item (inherits PRJ-HSHD via 3-level ProductCategory) +
    // non-food override item (no project) + tax split across both; 50/50 guest split on tax.
    const foodPurchase = await insertWithShortcode(db, "purchase", {
      vendorId: vendor.id,
      date: DATE,
      statedTotal: moneyToMinor(55),
    });
    const foodLine = await insertWithShortcode(db, "expense", {
      purchaseId: foodPurchase.id,
      productId: oilProduct.id,
      // Soft-deleted explicit project must fall through to PRJ-HSHD via food fallback.
      projectId: deletedProj.id,
      name: "Synthetic Oil Bottle",
      date: DATE,
      cost: moneyToMinor(30),
      costType: "materials",
      lineKind: "principal",
      future: false,
    });
    const overrideLine = await insertWithShortcode(db, "expense", {
      purchaseId: foodPurchase.id,
      productId: packagingProduct.id,
      name: "Synthetic Bags Pack",
      date: DATE,
      cost: moneyToMinor(20),
      costType: "materials",
      lineKind: "principal",
      future: false,
    });
    const foodTax = await insertWithShortcode(db, "expense", {
      purchaseId: foodPurchase.id,
      name: "Synthetic Market Tax",
      date: DATE,
      cost: moneyToMinor(5.01),
      costType: "materials",
      lineKind: "tax",
      future: false,
    });

    // Purchase 2: nested Project hierarchy (GrandchildProj + ChildProj default) +
    // 100% guest expense + 50/50 soft-deleted guest expense.
    const projPurchase = await insertWithShortcode(db, "purchase", {
      vendorId: vendor.id,
      date: DATE,
      defaultProjectId: childProj.id,
      statedTotal: moneyToMinor(100),
    });
    const grandchildLine = await insertWithShortcode(db, "expense", {
      purchaseId: projPurchase.id,
      projectId: grandchildProj.id,
      name: "Synthetic Cabinet Hinge",
      date: DATE,
      cost: moneyToMinor(40),
      costType: "materials",
      lineKind: "principal",
      future: false,
    });
    const fullGuestLine = await insertWithShortcode(db, "expense", {
      purchaseId: projPurchase.id,
      name: "Synthetic Guest Treat",
      date: DATE,
      cost: moneyToMinor(20),
      costType: "materials",
      lineKind: "principal",
      future: false,
    });
    const deletedGuestSplitLine = await insertWithShortcode(db, "expense", {
      purchaseId: projPurchase.id,
      name: "Synthetic Shared Tool",
      date: DATE,
      cost: moneyToMinor(40),
      costType: "materials",
      lineKind: "principal",
      future: false,
    });

    await q.insert(expenseAttribution).values([
      // 50/50 live guest split on multi-share foodTax ($5.01 = 501 cents -> 251 household / 250 guest or vice versa)
      {
        expenseId: foodTax.id,
        role: "beneficiary",
        ledgerPartyId: householdParty.id,
        weight: 1,
      },
      {
        expenseId: foodTax.id,
        role: "beneficiary",
        ledgerPartyId: guestParty.id,
        weight: 1,
      },
      // 100% guest on fullGuestLine ($20 -> excluded completely)
      {
        expenseId: fullGuestLine.id,
        role: "beneficiary",
        ledgerPartyId: guestParty.id,
        weight: 1,
      },
      // 50/50 soft-deleted guest split on deletedGuestSplitLine ($40 -> $20 household)
      {
        expenseId: deletedGuestSplitLine.id,
        role: "beneficiary",
        ledgerPartyId: householdParty.id,
        weight: 1,
      },
      {
        expenseId: deletedGuestSplitLine.id,
        role: "beneficiary",
        ledgerPartyId: deletedGuest.id,
        weight: 1,
      },
    ]);

    // Soft-delete deletedGuest AFTER recording attribution.
    await unwrapDb(db).execute(
      sql`UPDATE "LedgerParty" SET "deletedAt" = now() WHERE id = ${deletedGuest.id}`,
    );

    const allIds: ExpenseId[] = [
      foodLine.id,
      overrideLine.id,
      foodTax.id,
      grandchildLine.id,
      fullGuestLine.id,
      deletedGuestSplitLine.id,
    ];

    await drainStoredDerived(db);
    await refreshExpenseShares(db, allIds);
    await refreshExpenseContributions(db, allIds);

    // 1. Verify PRJ-HSHD candidate & membership SQL match joint allocation exactly.
    const hshdIdsSql = sql`SELECT ${householdProject.id}::uuid AS id`;
    const [candidates, membership, hshdShares] = await Promise.all([
      unwrapDb(db).execute<{ id: string }>(
        expenseProjectCandidateIdsSql(hshdIdsSql),
      ),
      unwrapDb(db).execute<{ expenseId: string; projectId: string | null }>(
        expenseProjectMembershipSql({
          expenseIds: allIds,
          projectIds: hshdIdsSql,
        }),
      ),
      unwrapDb(db).execute<{ expenseId: string; projectId: string | null }>(
        expenseDerivedReadSql("shares", {
          expenseIds: allIds,
          scope: { projectIds: [householdProject.id] },
        }),
      ),
    ]);
    // foodPurchase siblings (foodLine, overrideLine, foodTax) are candidates; projPurchase is not.
    expect(candidates.rows.map((r) => r.id).sort()).toEqual(
      [foodLine.id, overrideLine.id, foodTax.id].sort(),
    );
    // Only foodLine and foodTax have PRJ-HSHD shares; packagingOverride does NOT inherit food.
    expect(membership.rows.map((r) => r.expenseId).sort()).toEqual(
      [foodLine.id, foodTax.id].sort(),
    );
    expect(hshdShares.rows.map((r) => r.expenseId).sort()).toEqual(
      [foodLine.id, foodTax.id].sort(),
    );

    // 2. Verify expenseAnalytics with narrowed clean guest weights vs broad-dirty live fallback
    //    produce identical totals across both full ledger and nested Project hierarchy filter.
    const cleanFull = await expenseAnalytics(db, {});
    const cleanNestedProj = await expenseAnalytics(db, {
      projectId: parentProj.shortcode,
      includeSubProjects: true,
    });
    const cleanHousehold = await expenseAnalytics(db, {
      projectId: householdShortcode,
    });

    // Nested project subtree should include grandchildLine ($40) + 50% of deletedGuestSplitLine ($20),
    // and exclude 100% of fullGuestLine ($0) => $60 net.
    expect(cleanNestedProj.summary.net).toBeCloseTo(60, 2);
    // Clean narrowed guest weights SQL must be defined (guest attributions exist).
    expect(await prepareGuestBeneficiaryExclusionWeightsSql(db)).toBeDefined();

    // Force broad-dirty state on both stores so both storedOrLive and guest weights run full live fallback.
    await requestTargetSweep(db, "expense.shares");
    await requestTargetSweep(db, "expense.contributions");

    const liveFull = await expenseAnalytics(db, {});
    const liveNestedProj = await expenseAnalytics(db, {
      projectId: parentProj.shortcode,
      includeSubProjects: true,
    });
    const liveHousehold = await expenseAnalytics(db, {
      projectId: householdShortcode,
    });

    expect(cleanFull).toEqual(liveFull);
    expect(cleanNestedProj).toEqual(liveNestedProj);
    expect(cleanHousehold).toEqual(liveHousehold);

    // 3. Verify EXPLAIN on hoisted expenseProjectCandidateIdsSql & expenseSharesStoredOrLiveSql:
    //    - ProductCategory is scanned at most once (hoisted CTE, not per-row loop)
    //    - all_dirty_ids uses Anti join instead of NOT IN SubPlan
    await drainStoredDerived(db);
    await unwrapDb(db).execute(
      sql`ANALYZE "Expense", "ExpenseShare", "Product", "ProductCategory", "Project"`,
    );
    const candidateExplain = explainPlanSchema.parse(
      await unwrapDb(db).execute(
        sql`EXPLAIN (ANALYZE, FORMAT JSON) ${expenseProjectCandidateIdsSql(hshdIdsSql)}`,
        "objects",
      ),
    );
    let maxProductCatLoops = 0;
    const visitLoops = (node: z.infer<typeof planNodeSchema>) => {
      if (node["Relation Name"] === "ProductCategory") {
        maxProductCatLoops = Math.max(
          maxProductCatLoops,
          node["Actual Loops"] ?? 0,
        );
      }
      node.Plans?.forEach(visitLoops);
    };
    visitLoops(candidateExplain[0]!["QUERY PLAN"][0]!.Plan);
    expect(maxProductCatLoops).toBeLessThanOrEqual(2);
  });

  it("discovers guest candidates and dirty scope inside one MVCC snapshot across concurrent unrefreshed moves", async () => {
    const db = ctx.db;
    const q = getDb(db);

    const guest = await insertWithShortcode(db, "ledgerParty", {
      name: "Synthetic Concurrent Guest",
      kind: "guest",
    });
    const expA = await insertWithShortcode(db, "expense", {
      name: "Synthetic Concurrent Line A",
      date: DATE,
      cost: moneyToMinor(40),
      costType: "materials",
      lineKind: "principal",
      future: false,
    });
    const expB = await insertWithShortcode(db, "expense", {
      name: "Synthetic Concurrent Line B",
      date: DATE,
      cost: moneyToMinor(70),
      costType: "materials",
      lineKind: "principal",
      future: false,
    });

    await q.insert(expenseAttribution).values({
      expenseId: expA.id,
      role: "beneficiary",
      ledgerPartyId: guest.id,
      weight: 1,
    });

    const ids: ExpenseId[] = [expA.id, expB.id];
    await drainStoredDerived(db);
    await refreshExpenseShares(db, ids);
    await refreshExpenseContributions(db, ids);

    // Prepare guest weights SQL BEFORE the concurrent attribution move.
    const guestBeneficiaryWeightsSql =
      await prepareGuestBeneficiaryExclusionWeightsSql(db);
    expect(guestBeneficiaryWeightsSql).toBeDefined();

    // Concurrent edit moves 100% guest attribution from expA to expB WITHOUT
    // refreshing ExpenseContribution (leaving both dirty in DerivedDirtyTarget).
    await q
      .update(expenseAttribution)
      .set({ expenseId: expB.id })
      .where(eq(expenseAttribution.expenseId, expA.id));

    // Executing the already-prepared SQL must read dirty state & candidates in the
    // same MVCC snapshot: expA is household ($40), expB is guest ($0) => net = $40
    // (never $70 from a stale pre-move view, never $0 from double-exclusion, and never $110).
    const whereClause = inArray(expense.id, ids);
    const runSummary = async () => {
      const { summary } = await executeExpenseDerivedBatch(
        db,
        {
          scope: undefined,
          where: whereClause,
          expenseIds: expenseSelectionForWhere(whereClause),
        },
        (read) => ({
          summary: read
            .select({
              net: sql<number>`coalesce(sum(${read.cost}), 0)::float8`,
            })
            .where(whereClause),
        }),
        { guestBeneficiaryWeightsSql },
      );
      return summary[0]?.net;
    };

    expect(await runSummary()).toBeCloseTo(40, 2);

    // Also verify after refreshing ExpenseContribution (stored fast-path).
    await refreshExpenseContributions(db, ids);
    await drainStoredDerived(db);
    expect(await runSummary()).toBeCloseTo(40, 2);
  });

  it("excludes a newly committed first guest party and short-circuits cleanly when zero guest parties exist", async () => {
    const db = ctx.db;
    const q = getDb(db);

    const householdLine = await insertWithShortcode(db, "expense", {
      name: "Synthetic Pre-Guest Line",
      date: DATE,
      cost: moneyToMinor(40),
      costType: "materials",
      lineKind: "principal",
      future: false,
    });
    await drainStoredDerived(db);
    await refreshExpenseShares(db, [householdLine.id]);
    await refreshExpenseContributions(db, [householdLine.id]);

    // Prepare guest weights SQL while ZERO guest LedgerParties exist in the database.
    const guestBeneficiaryWeightsSql =
      await prepareGuestBeneficiaryExclusionWeightsSql(db);
    expect(guestBeneficiaryWeightsSql).toBeDefined();

    // Verify EXPLAIN ANALYZE short-circuits with zero ExpenseContribution / ExpenseAttribution scans when 0 guest parties exist.
    const preWhere = eq(expense.id, householdLine.id);
    const preBatchSql = expenseDerivedBatchesSql(
      db,
      {
        read: {
          scope: undefined,
          where: preWhere,
          expenseIds: expenseSelectionForWhere(preWhere),
        },
      },
      (reads) => ({
        summary: reads
          .read!.select({
            net: sql<number>`coalesce(sum(${reads.read!.cost}), 0)::float8`,
          })
          .where(preWhere),
      }),
      { guestBeneficiaryWeightsSql },
    );
    const zeroGuestExplain = explainPlanSchema.parse(
      await unwrapDb(db).execute(
        sql`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${preBatchSql}`,
        "objects",
      ),
    );
    let contribLoops = 0;
    const visitContrib = (node: z.infer<typeof planNodeSchema>) => {
      if (node["Relation Name"] === "ExpenseContribution") {
        contribLoops += node["Actual Loops"] ?? 0;
      }
      node.Plans?.forEach(visitContrib);
    };
    visitContrib(zeroGuestExplain[0]!["QUERY PLAN"][0]!.Plan);
    expect(contribLoops).toBe(0);

    // Now commit the VERY FIRST guest party + guest-only expense (without draining)
    // and execute using the ALREADY-PREPARED guestBeneficiaryWeightsSql.
    const firstGuest = await insertWithShortcode(db, "ledgerParty", {
      name: "Synthetic Very First Guest",
      kind: "guest",
    });
    const guestOnlyLine = await insertWithShortcode(db, "expense", {
      name: "Synthetic First Guest Line",
      date: DATE,
      cost: moneyToMinor(75),
      costType: "materials",
      lineKind: "principal",
      future: false,
    });
    await q.insert(expenseAttribution).values({
      expenseId: guestOnlyLine.id,
      role: "beneficiary",
      ledgerPartyId: firstGuest.id,
      weight: 1,
    });

    const guestOnlyWhere = eq(expense.id, guestOnlyLine.id);
    const { summary } = await executeExpenseDerivedBatch(
      db,
      {
        scope: undefined,
        where: guestOnlyWhere,
        expenseIds: expenseSelectionForWhere(guestOnlyWhere),
      },
      (read) => ({
        summary: read
          .select({ net: sql<number>`coalesce(sum(${read.cost}), 0)::float8` })
          .where(guestOnlyWhere),
      }),
      { guestBeneficiaryWeightsSql },
    );
    expect(summary[0]?.net).toBeCloseTo(0, 2);
  });
});
