import {
  completenessScore,
  type DataCheck,
  dataChecksByEntity,
  qualityScoreBand,
} from "@cubby/schemas/data-quality";
import type { EntityQualityCheckState } from "@cubby/schemas/data-quality-shape";
import { fieldValueOf } from "@cubby/schemas/field-envelope";
import { type EntityId, parseShortcodeFor } from "@cubby/schemas/identifiers";
import { sql } from "drizzle-orm";
import { createRepoEntity } from "tooling/factories/repo";
import { TEST_ACTOR, withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import {
  findOrCreateVendor,
  readVendorById,
} from "~/domains/vendor/server/repo/vendor";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { unwrapDb } from "~/server/db/helpers/core";
import {
  expense,
  product,
  purchase,
  spendingCategory,
} from "~/server/db/schema";
import { entityCommandSchema } from "~/server/entity-kernel/contracts";
import { executeEntity, executeEntityAs } from "~/server/entity-kernel/execute";
import { requireActor } from "~/server/http/request-context";
import { drainStoredDerived } from "~/server/testing/background-queue";
import { publishQualityFixtures } from "~/server/testing/quality.fixtures";
import {
  createProductFixture,
  listProductsFixture,
  makeExpenseInput,
  makeProductInput,
} from "~/server/testing/repo.fixtures";
import { createTestRequestContext } from "~/server/testing/request-context";

import { storedEntryFor } from "./entry";
import { setDataException } from "./exceptions";
import { loadDataQualities } from "./hydrate";
import { qualitySortKeySql, scoreBandSql, scoreSql, statusSql } from "./sql";

const page = { pageIndex: 0, pageSize: 50 };
const checks = dataChecksByEntity.product.options;
const assessed: readonly DataCheck[] = [
  "product_brand",
  "product_external_id",
  "product_category",
  "product_price",
  "product_image",
  "product_cutout",
  "amazon_asin",
  "product_unpurchased",
  "product_nutrition",
  "product_package_size",
  "product_display_image",
];

/** Every product check not_applicable except the named states. */
const snapshot = (
  states: Partial<Record<DataCheck, EntityQualityCheckState>>,
): Record<string, EntityQualityCheckState> =>
  Object.fromEntries(
    checks.map((check) => [check, states[check] ?? "not_applicable"]),
  );
const passing = (picked: readonly DataCheck[]) =>
  Object.fromEntries(picked.map((check) => [check, "pass" as const]));

/**
 * The list sort and the score-band filter read the exact integer the row
 * displays. Synthetic snapshots isolate the ordering rule from check
 * evaluation: a record with fewer gaps but a lower score must rank first.
 */
describe("data quality: numeric score sort and score bands", () => {
  const ctx = withTestDb();

  const seed = async () => {
    const make = (name: string) =>
      createProductFixture(
        ctx.db,
        makeProductInput({ name, model: null, brandId: null }),
        TEST_ACTOR,
      );
    const rows = {
      // 1 pass, 1 gap: score 50, one gap.
      half: await make("DQ score half"),
      // 9 pass, 2 gaps: score 82, two gaps. Gap count alone ranked it first.
      mostly: await make("DQ score mostly"),
      // Every assessed check passes but a diagnostic defect is open: 100, defect.
      defect: await make("DQ score defect"),
      complete: await make("DQ score complete"),
      unassessed: await make("DQ score unassessed"),
    };
    await publishQualityFixtures(ctx.db, "product");
    const states = {
      half: snapshot({ product_brand: "pass", product_price: "gap" }),
      mostly: snapshot({
        ...passing(
          assessed.filter(
            (c) => c !== "product_nutrition" && c !== "product_package_size",
          ),
        ),
        product_nutrition: "gap",
        product_package_size: "gap",
      }),
      defect: snapshot({ ...passing(assessed), product_orphaned: "gap" }),
      complete: snapshot(passing(assessed)),
      unassessed: snapshot({}),
    } satisfies Record<keyof typeof rows, unknown>;
    for (const [key, row] of Object.entries(rows)) {
      await unwrapDb(ctx.db).execute(sql`
        UPDATE "QualitySnapshot" SET checks = ${JSON.stringify(states[key as keyof typeof rows])}::jsonb
        WHERE "entityId" = ${row.entityId} AND kind = ${"product"}
          AND "rulesVersion" = ${storedEntryFor("product").rulesVersion}`);
    }
    return rows;
  };

  it("stores the score completenessScore displays", async () => {
    const rows = await seed();
    const scores = await unwrapDb(ctx.db).execute<{
      id: string;
      score: number | null;
    }>(sql`SELECT ${product.id} AS id, ${scoreSql("product")} AS score
      FROM ${product} WHERE ${product.id}::text = ANY(${textArrayParam(
        Object.values(rows).map((row) => row.entityId),
      )})`);
    const byId = new Map(scores.rows.map((row) => [row.id, row.score]));
    // Published snapshots: the same integers tiered `completenessScore` returns.
    expect(byId.get(rows.half.entityId)).toBe(completenessScore(2, 2));
    expect(byId.get(rows.half.entityId)).toBe(50);
    // 14 earned / 18 total weight -> 78
    expect(byId.get(rows.mostly.entityId)).toBe(completenessScore(14, 4));
    expect(byId.get(rows.mostly.entityId)).toBe(78);
    // Open defect caps numeric score at 99 (never 100/100 Defect).
    expect(byId.get(rows.defect.entityId)).toBe(99);
    expect(byId.get(rows.complete.entityId)).toBe(completenessScore(18, 0));
    expect(byId.get(rows.unassessed.entityId)).toBeNull();
  });

  it("sorts defects first, then the lowest score, unassessed last", async () => {
    const rows = await seed();
    const ids = Object.values(rows).map((row) => row.id);
    const order = async (direction: "asc" | "desc") =>
      (
        await listProductsFixture(
          ctx.db,
          { ids },
          [{ orderBy: "dataQuality", direction }],
          page,
        )
      ).data.map((row) => row.id);

    expect(await order("asc")).toEqual([
      rows.defect.id,
      rows.half.id,
      rows.mostly.id,
      rows.complete.id,
      rows.unassessed.id,
    ]);
    expect(await order("desc")).toEqual([
      rows.complete.id,
      rows.defect.id,
      rows.mostly.id,
      rows.half.id,
      rows.unassessed.id,
    ]);
  });

  it("filters by score band; a defect outranks its score", async () => {
    const rows = await seed();
    const ids = Object.values(rows).map((row) => row.id);
    const listed = async (filters: Record<string, unknown>) =>
      new Set(
        (
          await listProductsFixture(ctx.db, { ids, ...filters }, [], page)
        ).data.map((row) => row.id),
      );
    expect(await listed({ dataScoreBand: ["defect"] })).toEqual(
      new Set([rows.defect.id]),
    );
    expect(await listed({ dataScoreBand: ["low"] })).toEqual(
      new Set([rows.half.id]),
    );
    expect(await listed({ dataScoreBand: ["partial"] })).toEqual(
      new Set([rows.mostly.id]),
    );
    expect(await listed({ dataScoreBand: ["complete"] })).toEqual(
      new Set([rows.complete.id]),
    );
    expect(await listed({ dataScoreBand: ["low", "partial"] })).toEqual(
      new Set([rows.half.id, rows.mostly.id]),
    );
    // Exclude keeps the unassessed record, like the status filter.
    expect(await listed({ dataScoreExclude: ["defect"] })).toEqual(
      new Set([
        rows.half.id,
        rows.mostly.id,
        rows.complete.id,
        rows.unassessed.id,
      ]),
    );
  });

  it("agrees between TS and SQL on score, band, and sort order for essential itemization gaps on Purchase and Expense", async () => {
    const vendorId = await findOrCreateVendor(
      ctx.db,
      "Synthetic Essential Vendor",
    );
    const v = await readVendorById(ctx.db, vendorId);
    const { output: project } = await createRepoEntity(ctx, "project", {
      name: "Synthetic Essential Project",
      defaultTrade: "building",
    });

    const purchaseChecks = dataChecksByEntity.purchase.options;
    const purchaseSnapshot = (
      states: Partial<Record<DataCheck, EntityQualityCheckState>>,
    ) =>
      Object.fromEntries(
        purchaseChecks.map((check) => [
          check,
          states[check] ?? "not_applicable",
        ]),
      );
    const makePurchase = (orderId: string) =>
      createRepoEntity(ctx, "purchase", {
        vendorId: v.id,
        defaultProjectId: project.id,
        date: "2026-04-01",
        orderId,
        statedTotal: 50,
      });

    const purchases = {
      // 9 passed + purchase_itemization gap + order_id gap -> 41 (low)
      unitemizedAndOrderId: await makePurchase("SYN-ESS-1"),
      // 10 passed + purchase_itemization gap -> 45 (low)
      unitemizedOnly: await makePurchase("SYN-ESS-2"),
      // 9 passed + 2 non-essential gaps (purchase_itemization passed) -> 82 (partial)
      itemizedTwoGaps: await makePurchase("SYN-ESS-3"),
      // 10 passed + purchase_itemization not_applicable + 1 non-essential gap -> 91 (partial)
      notApplicableOneGap: await makePurchase("SYN-ESS-4"),
      // 11 passed -> 100 (complete)
      complete: await makePurchase("SYN-ESS-5"),
    };
    const basePass = passing([
      "purchase_vendor_account",
      "purchase_date",
      "stated_total",
      "empty_expenses",
      "purchase_itemization_expectation",
      "unpriced_expense",
      "paperwork_mismatch",
      "settlement_reference",
      "settlement_mismatch",
    ]);
    await publishQualityFixtures(ctx.db, "purchase");
    const purchaseStates = {
      unitemizedAndOrderId: purchaseSnapshot({
        ...basePass,
        order_id: "gap",
        purchase_itemization: "gap",
      }),
      unitemizedOnly: purchaseSnapshot({
        ...basePass,
        order_id: "pass",
        purchase_itemization: "gap",
      }),
      itemizedTwoGaps: purchaseSnapshot({
        ...basePass,
        order_id: "gap",
        stated_total: "gap",
        purchase_itemization: "pass",
      }),
      notApplicableOneGap: purchaseSnapshot({
        ...basePass,
        order_id: "gap",
        purchase_spending_category_origin: "pass",
        purchase_itemization: "not_applicable",
      }),
      complete: purchaseSnapshot({
        ...basePass,
        order_id: "pass",
        purchase_itemization: "pass",
      }),
    } satisfies Record<keyof typeof purchases, unknown>;
    for (const [key, row] of Object.entries(purchases)) {
      await unwrapDb(ctx.db).execute(sql`
        UPDATE "QualitySnapshot" SET checks = ${JSON.stringify(purchaseStates[key as keyof typeof purchases])}::jsonb
        WHERE "entityId" = ${row.entityId} AND kind = ${"purchase"}
          AND "rulesVersion" = ${storedEntryFor("purchase").rulesVersion}`);
    }

    const purchaseIds = Object.values(purchases).map((r) => r.entityId);
    const sqlPurchases = await unwrapDb(ctx.db).execute<{
      id: string;
      score: number | null;
      band: string | null;
    }>(sql`SELECT ${purchase.id} AS id,
        ${scoreSql("purchase", purchase)} AS score,
        ${scoreBandSql("purchase", purchase)} AS band
      FROM ${purchase}
      WHERE ${purchase.id}::text = ANY(${textArrayParam(purchaseIds)})
      ORDER BY ${qualitySortKeySql("purchase", purchase, "asc")} asc NULLS LAST`);
    const tsPurchases = await loadDataQualities(
      ctx.db,
      "purchase",
      purchaseIds,
      "stored",
    );

    expect(sqlPurchases.rows.map((r) => r.id)).toEqual([
      purchases.unitemizedAndOrderId.entityId,
      purchases.unitemizedOnly.entityId,
      purchases.itemizedTwoGaps.entityId,
      purchases.notApplicableOneGap.entityId,
      purchases.complete.entityId,
    ]);
    for (const row of sqlPurchases.rows) {
      const ts = tsPurchases.get(row.id as (typeof purchaseIds)[number])!;
      expect(row.score).toBe(ts.score);
      expect(row.band).toBe(qualityScoreBand(ts.status, ts.score));
    }
    expect(
      tsPurchases.get(purchases.unitemizedAndOrderId.entityId)?.score,
    ).toBe(completenessScore(14, 4, true));
    expect(tsPurchases.get(purchases.unitemizedOnly.entityId)?.score).toBe(42);
    expect(tsPurchases.get(purchases.itemizedTwoGaps.entityId)?.score).toBe(89);
    expect(tsPurchases.get(purchases.notApplicableOneGap.entityId)?.score).toBe(
      94,
    );
    expect(tsPurchases.get(purchases.complete.entityId)?.score).toBe(100);

    // Same TS-vs-SQL agreement for Expense with `expense_itemization`.
    const expenseChecksList = dataChecksByEntity.expense.options;
    const expenseSnapshot = (
      states: Partial<Record<DataCheck, EntityQualityCheckState>>,
    ) =>
      Object.fromEntries(
        expenseChecksList.map((check) => [
          check,
          states[check] ?? "not_applicable",
        ]),
      );
    const makeExpense = (name: string) =>
      createRepoEntity(
        ctx,
        "expense",
        makeExpenseInput({
          name,
          date: "2026-04-01",
          cost: 25,
          purchaseId: purchases.complete.output.id,
          projectId: project.id,
        }),
      );
    const expenses = {
      unitemized: await makeExpense("Synthetic Essential Expense Unitemized"),
      nonEssentialGap: await makeExpense("Synthetic Essential Expense Partial"),
      complete: await makeExpense("Synthetic Essential Expense Complete"),
    };
    await publishQualityFixtures(ctx.db, "expense");
    const expenseStates = {
      // expense_cost(3) + expense_spending_category(3) passed, expense_itemization(3) gap -> round(50*6/9) = 33 (low)
      unitemized: expenseSnapshot({
        expense_label: "pass",
        expense_receipt_role: "pass",
        expense_cost: "pass",
        expense_spending_category: "pass",
        expense_itemization: "gap",
      }),
      // 3 essential passed (9 wt) + 1 polish gap (expense_quantity, 1 wt) -> 90 (partial)
      nonEssentialGap: expenseSnapshot({
        expense_label: "pass",
        expense_receipt_role: "pass",
        expense_cost: "pass",
        expense_spending_category: "pass",
        expense_itemization: "pass",
        expense_quantity: "gap",
      }),
      // all assessed passed -> 100 (complete)
      complete: expenseSnapshot({
        expense_label: "pass",
        expense_receipt_role: "pass",
        expense_cost: "pass",
        expense_spending_category: "pass",
        expense_itemization: "pass",
      }),
    } satisfies Record<keyof typeof expenses, unknown>;
    for (const [key, row] of Object.entries(expenses)) {
      await unwrapDb(ctx.db).execute(sql`
        UPDATE "QualitySnapshot" SET checks = ${JSON.stringify(expenseStates[key as keyof typeof expenses])}::jsonb
        WHERE "entityId" = ${row.entityId} AND kind = ${"expense"}
          AND "rulesVersion" = ${storedEntryFor("expense").rulesVersion}`);
    }
    const expenseIds = Object.values(expenses).map((r) => r.entityId);
    const sqlExpenses = await unwrapDb(ctx.db).execute<{
      id: string;
      score: number | null;
      band: string | null;
    }>(sql`SELECT ${expense.id} AS id,
        ${scoreSql("expense", expense)} AS score,
        ${scoreBandSql("expense", expense)} AS band
      FROM ${expense}
      WHERE ${expense.id}::text = ANY(${textArrayParam(expenseIds)})
      ORDER BY ${qualitySortKeySql("expense", expense, "asc")} asc NULLS LAST`);
    const tsExpenses = await loadDataQualities(
      ctx.db,
      "expense",
      expenseIds,
      "stored",
    );
    expect(sqlExpenses.rows.map((r) => r.id)).toEqual([
      expenses.unitemized.entityId,
      expenses.nonEssentialGap.entityId,
      expenses.complete.entityId,
    ]);
    for (const row of sqlExpenses.rows) {
      const ts = tsExpenses.get(row.id as (typeof expenseIds)[number])!;
      expect(row.score).toBe(ts.score);
      expect(row.band).toBe(qualityScoreBand(ts.status, ts.score));
    }
    expect(tsExpenses.get(expenses.unitemized.entityId)?.score).toBe(33);
    expect(sqlExpenses.rows[0]?.band).toBe("low");
    expect(tsExpenses.get(expenses.nonEssentialGap.entityId)?.score).toBe(90);
    expect(sqlExpenses.rows[1]?.band).toBe("partial");
    expect(tsExpenses.get(expenses.complete.entityId)?.score).toBe(100);
    expect(sqlExpenses.rows[2]?.band).toBe("complete");
  });

  it("halves a Purchase with a waiting purchase_itemization waiver identically across SQL, list, detail, and band", async () => {
    const req = requireActor(
      createTestRequestContext(ctx.db, {
        auth: { userId: ctx.actor.userId },
      }),
    );
    const vendorId = await findOrCreateVendor(
      ctx.db,
      "Synthetic Waiting Waiver Vendor",
    );
    const v = await readVendorById(ctx.db, vendorId);
    const { output: project } = await createRepoEntity(ctx, "project", {
      name: "Synthetic Waiting Waiver Project",
      defaultTrade: "building",
    });
    const cat = await executeEntity(
      req,
      entityCommandSchema.parse({
        action: "create",
        entity: "spendingCategory",
        data: {
          name: "Synthetic Waiting Waiver Category",
          itemizationExpectation: "required",
          productExpectation: "not_expected",
        },
      }),
    );
    if (cat.action !== "create")
      throw new Error("Expected spendingCategory create");
    const catCode = parseShortcodeFor("spendingCategory", cat.item.id);

    const pur = await createRepoEntity(ctx, "purchase", {
      vendorId: v.id,
      defaultProjectId: project.id,
      spendingCategoryId: catCode,
      itemizationExpectation: "required",
      date: "2026-04-03",
      orderId: "SYN-WAIT-1",
      statedTotal: 50,
    });
    await createRepoEntity(
      ctx,
      "expense",
      makeExpenseInput({
        name: "Synthetic Waiting Allocation Line",
        date: "2026-04-03",
        cost: 50,
        purchaseId: pur.output.id,
        projectId: project.id,
        spendingCategoryId: catCode,
        lineKind: "principal",
        lineBasis: "allocation",
        productId: null,
      }),
    );
    await drainStoredDerived(ctx.db);

    await setDataException(
      ctx.db,
      {
        entityId: pur.output.id,
        check: "purchase_itemization",
        reason: "history_expired",
        note: "Synthetic order history expired.",
      },
      ctx.actor,
    );
    await drainStoredDerived(ctx.db);

    // Confirm the persisted snapshot stores "waived" (which checklistStatesSql rewrites to "gap").
    const [rawSnapshot] = await unwrapDb(ctx.db).execute<{
      state: string | null;
    }>(
      sql`SELECT checks->>'purchase_itemization' AS state
        FROM "QualitySnapshot"
        WHERE "entityId" = ${pur.entityId}
          AND kind = ${"purchase"}
          AND "rulesVersion" = ${storedEntryFor("purchase").rulesVersion}`,
      "objects",
    );
    expect(rawSnapshot?.state).toBe("waived");

    // 1. SQL score and band (via checklistStatesSql).
    const [sqlRow] = await unwrapDb(ctx.db).execute<{
      score: number | null;
      band: string | null;
    }>(
      sql`SELECT ${scoreSql("purchase", purchase)} AS score,
          ${scoreBandSql("purchase", purchase)} AS band
        FROM ${purchase}
        WHERE ${purchase.id} = ${pur.entityId}`,
      "objects",
    );

    // 2. TS stored & live hydration (via qualityTerms).
    const tsStored = (
      await loadDataQualities(ctx.db, "purchase", [pur.entityId], "stored")
    ).get(pur.entityId)!;
    const tsLive = (
      await loadDataQualities(ctx.db, "purchase", [pur.entityId], "live")
    ).get(pur.entityId)!;

    // 3. Real list query filtered by dataScoreBand: ["low"] and detail get query.
    const lowList = await executeEntityAs(req, "list", {
      entity: "purchase",
      filters: { ids: [pur.output.id], dataScoreBand: ["low"] },
      pageIndex: 0,
      pageSize: 10,
    });
    const partialList = await executeEntityAs(req, "list", {
      entity: "purchase",
      filters: { ids: [pur.output.id], dataScoreBand: ["partial"] },
      pageIndex: 0,
      pageSize: 10,
    });
    const detail = await executeEntityAs(req, "get", {
      entity: "purchase",
      id: pur.output.id,
      missing: "error",
    });
    if (!detail.item) throw new Error("Expected purchase item");

    const expectedHalved = completenessScore(
      tsStored.earnedWeight!,
      tsStored.totalWeight! - tsStored.earnedWeight!,
      true,
      tsStored.exempt > 0,
    );
    expect(expectedHalved).not.toBeNull();
    expect(expectedHalved!).toBeLessThan(60);
    expect(sqlRow?.score).toBe(expectedHalved);
    expect(sqlRow?.band).toBe("low");
    expect(tsStored.score).toBe(expectedHalved);
    expect(tsLive.score).toBe(expectedHalved);
    expect(qualityScoreBand(tsStored.status, tsStored.score)).toBe("low");
    expect(qualityScoreBand(tsLive.status, tsLive.score)).toBe("low");
    expect(tsStored.gaps.map((g) => g.check)).toContain("purchase_itemization");
    expect(tsLive.gaps.map((g) => g.check)).toContain("purchase_itemization");
    expect(lowList.items).toHaveLength(1);
    expect(fieldValueOf(lowList.items[0]!.fields.dataQuality)?.score).toBe(
      expectedHalved,
    );
    expect(partialList.items).toHaveLength(0);
    expect(fieldValueOf(detail.item.fields.dataQuality)?.score).toBe(
      expectedHalved,
    );
  });

  it("maintains SQL/TS parity for waived defects, all-exempt, defect-only entities, and universal invariants", async () => {
    const vendorId = await findOrCreateVendor(
      ctx.db,
      "Synthetic Parity Vendor",
    );
    const v = await readVendorById(ctx.db, vendorId);
    const { output: project } = await createRepoEntity(ctx, "project", {
      name: "Synthetic Parity Project",
      defaultTrade: "building",
    });

    // 1. Purchase with a waived defect + all weighted checks passing -> score 99, complete_with_exceptions, partial.
    const waivedDefectPurchase = await createRepoEntity(ctx, "purchase", {
      vendorId: v.id,
      defaultProjectId: project.id,
      date: "2026-04-04",
      orderId: "SYN-PARITY-WD",
      statedTotal: 50,
    });
    await publishQualityFixtures(ctx.db, "purchase");
    const purchaseChecks = dataChecksByEntity.purchase.options;
    const waivedDefectStates = Object.fromEntries(
      purchaseChecks.map((check) => [
        check,
        check === "paperwork_mismatch"
          ? "waived"
          : check === "purchase_date" || check === "order_id"
            ? "pass"
            : "not_applicable",
      ]),
    );
    await unwrapDb(ctx.db).execute(sql`
      UPDATE "QualitySnapshot" SET checks = ${JSON.stringify(waivedDefectStates)}::jsonb
      WHERE "entityId" = ${waivedDefectPurchase.entityId} AND kind = ${"purchase"}
        AND "rulesVersion" = ${storedEntryFor("purchase").rulesVersion}`);

    const [wdSql] = await unwrapDb(ctx.db).execute<{
      score: number | null;
      status: string;
      band: string | null;
    }>(
      sql`SELECT ${scoreSql("purchase", purchase)} AS score,
          ${statusSql("purchase", purchase)} AS status,
          ${scoreBandSql("purchase", purchase)} AS band
        FROM ${purchase} WHERE ${purchase.id} = ${waivedDefectPurchase.entityId}`,
      "objects",
    );
    const wdTs = (
      await loadDataQualities(
        ctx.db,
        "purchase",
        [waivedDefectPurchase.entityId],
        "stored",
      )
    ).get(waivedDefectPurchase.entityId)!;
    expect(wdSql).toEqual({
      score: 99,
      status: "complete_with_exceptions",
      band: "partial",
    });
    expect(wdTs.score).toBe(wdSql?.score);
    expect(wdTs.status).toBe(wdSql?.status);
    expect(qualityScoreBand(wdTs.status, wdTs.score)).toBe(wdSql?.band);

    // 2. Purchase where all applicable checks are waived -> score null, complete_with_exceptions, band null.
    const allExemptPurchase = await createRepoEntity(ctx, "purchase", {
      vendorId: v.id,
      defaultProjectId: project.id,
      date: "2026-04-04",
      orderId: "SYN-PARITY-AE",
      statedTotal: 50,
    });
    await publishQualityFixtures(ctx.db, "purchase");
    const allExemptStates = Object.fromEntries(
      purchaseChecks.map((check) => [
        check,
        check === "order_id" ? "waived" : "not_applicable",
      ]),
    );
    await unwrapDb(ctx.db).execute(sql`
      UPDATE "QualitySnapshot" SET checks = ${JSON.stringify(allExemptStates)}::jsonb
      WHERE "entityId" = ${allExemptPurchase.entityId} AND kind = ${"purchase"}
        AND "rulesVersion" = ${storedEntryFor("purchase").rulesVersion}`);
    const [aeSql] = await unwrapDb(ctx.db).execute<{
      score: number | null;
      status: string;
      band: string | null;
    }>(
      sql`SELECT ${scoreSql("purchase", purchase)} AS score,
          ${statusSql("purchase", purchase)} AS status,
          ${scoreBandSql("purchase", purchase)} AS band
        FROM ${purchase} WHERE ${purchase.id} = ${allExemptPurchase.entityId}`,
      "objects",
    );
    const aeTs = (
      await loadDataQualities(
        ctx.db,
        "purchase",
        [allExemptPurchase.entityId],
        "stored",
      )
    ).get(allExemptPurchase.entityId)!;
    expect(aeSql).toEqual({
      score: null,
      status: "complete_with_exceptions",
      band: null,
    });
    expect(aeTs.score).toBe(aeSql?.score);
    expect(aeTs.status).toBe(aeSql?.status);
    expect(qualityScoreBand(aeTs.status, aeTs.score)).toBe(aeSql?.band);

    // 3. Defect-only system entity (spendingCategory): clean -> not_assessed + null; open defect -> defect + null.
    const req = requireActor(
      createTestRequestContext(ctx.db, { auth: { userId: ctx.actor.userId } }),
    );
    const catClean = await executeEntity(
      req,
      entityCommandSchema.parse({
        action: "create",
        entity: "spendingCategory",
        data: {
          name: "Synthetic Parity Clean Category",
          itemizationExpectation: "required",
          productExpectation: "not_expected",
        },
      }),
    );
    if (catClean.action !== "create")
      throw new Error("Expected spendingCategory create");
    const catCleanId = (
      await unwrapDb(ctx.db).execute<{ id: EntityId<"spendingCategory"> }>(
        sql`SELECT id FROM "SpendingCategory" WHERE name = ${"Synthetic Parity Clean Category"}`,
        "objects",
      )
    )[0]!.id;
    await publishQualityFixtures(ctx.db, "spendingCategory");
    const [cleanCatSql] = await unwrapDb(ctx.db).execute<{
      score: number | null;
      status: string;
      band: string | null;
    }>(
      sql`SELECT ${scoreSql("spendingCategory", spendingCategory)} AS score,
          ${statusSql("spendingCategory", spendingCategory)} AS status,
          ${scoreBandSql("spendingCategory", spendingCategory)} AS band
        FROM ${spendingCategory} WHERE ${spendingCategory.id} = ${catCleanId}`,
      "objects",
    );
    const cleanCatTs = (
      await loadDataQualities(
        ctx.db,
        "spendingCategory",
        [catCleanId],
        "stored",
      )
    ).get(catCleanId)!;
    expect(cleanCatSql).toEqual({
      score: null,
      status: "not_assessed",
      band: null,
    });
    expect(cleanCatTs.score).toBe(cleanCatSql?.score);
    expect(cleanCatTs.status).toBe(cleanCatSql?.status);
    expect(qualityScoreBand(cleanCatTs.status, cleanCatTs.score)).toBe(
      cleanCatSql?.band,
    );

    // Flip one defect check to gap on spendingCategory -> defect + null score + defect band.
    await unwrapDb(ctx.db).execute(sql`
      UPDATE "QualitySnapshot"
      SET checks = ${JSON.stringify({
        spending_category_itemization_expectation: "gap",
        spending_category_product_expectation: "pass",
      })}::jsonb
      WHERE "entityId" = ${catCleanId} AND kind = ${"spendingCategory"}
        AND "rulesVersion" = ${storedEntryFor("spendingCategory").rulesVersion}`);
    const [defectCatSql] = await unwrapDb(ctx.db).execute<{
      score: number | null;
      status: string;
      band: string | null;
    }>(
      sql`SELECT ${scoreSql("spendingCategory", spendingCategory)} AS score,
          ${statusSql("spendingCategory", spendingCategory)} AS status,
          ${scoreBandSql("spendingCategory", spendingCategory)} AS band
        FROM ${spendingCategory} WHERE ${spendingCategory.id} = ${catCleanId}`,
      "objects",
    );
    const defectCatTs = (
      await loadDataQualities(
        ctx.db,
        "spendingCategory",
        [catCleanId],
        "stored",
      )
    ).get(catCleanId)!;
    expect(defectCatSql).toEqual({
      score: null,
      status: "defect",
      band: "defect",
    });
    expect(defectCatTs.score).toBe(defectCatSql?.score);
    expect(defectCatTs.status).toBe(defectCatSql?.status);
    expect(qualityScoreBand(defectCatTs.status, defectCatTs.score)).toBe(
      defectCatSql?.band,
    );
  });
});
