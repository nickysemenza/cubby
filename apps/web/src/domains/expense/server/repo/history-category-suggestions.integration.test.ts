import { BASELINE_GUESS_PROBABILITY } from "@cubby/schemas/ai-evaluation";
import { entitySchema } from "@cubby/schemas/entity";
import { expenseLineKindSchema } from "@cubby/schemas/expense-line-kind";
import { answerProducer } from "@cubby/schemas/field-provenance";
import {
  parseShortcodeFor,
  type ExpenseId,
  type PurchaseId,
  type SpendingCategoryId,
  type VendorId,
} from "@cubby/schemas/identifiers";
import { productCategoryFeature } from "@cubby/schemas/product-category-fields";
import { runStepDeclaration } from "@cubby/schemas/run-fields";
import { vendorSpendingProfile } from "@cubby/schemas/spending-classification";
import { nullableWholeCentToMinor } from "@cubby/schemas/values/money";
import { eq, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";
import { z } from "zod";

import { expenseAnalyzeWorkflow } from "~/domains/expense/server/operations/expense.server";
import {
  createPurchaseEventRecord,
  updatePurchaseEventRecords,
} from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import { maintenanceStepDrivers } from "~/domains/maintenance/server/service/maintenance-run";
import { launchMaintenanceRun } from "~/domains/maintenance/server/service/maintenance.service";
import {
  advanceStepRun,
  type StepPlan,
} from "~/domains/run/server/service/step-run";
import {
  applySpendingClassificationReview,
  previewSpendingClassificationReview,
} from "~/domains/spending-category/server/repo/spending-classification-review";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { readDecisionCoverage } from "~/server/ai/fields/repo/decision-coverage";
import { FIELD_SUGGESTION_FEATURE } from "~/server/ai/policy/features";
import { getDb, unwrapDb } from "~/server/db/helpers/core";
import {
  expense as expenseTable,
  productCategory,
  run as runTable,
  spendingCategory,
  vendor as vendorTable,
} from "~/server/db/schema";
import { answer, decision } from "~/server/db/tables/field-provenance";
import { entityKernelContextSchema } from "~/server/entity-kernel/adapter";
import { executeEntity } from "~/server/entity-kernel/execute";
import { explainField } from "~/server/generic/field-explanation/operations/field-explanation.server";
import {
  captureBackgroundQueue,
  withTestRunExecution,
} from "~/server/testing/background-queue";
import { drainFixtureDerivedWrites } from "~/server/testing/derived-refresh";
import { publishQualityFixtures } from "~/server/testing/quality.fixtures";
import { createTestRequestContext } from "~/server/testing/request-context";

import {
  effectiveExpenseSpendingCategoriesSql,
  effectiveExpenseSpendingCategorySql,
  expenseSpendingCategoryResolutionSql,
} from "./expense-category-resolution";
import {
  HISTORY_CATEGORY_SUGGESTION_FEATURE,
  HISTORY_CATEGORY_SUGGESTION_PROMPT_VERSION,
} from "./expense-category-suggestion-sql";
import {
  refreshHistoryCategorySuggestionsPage,
  selectHistorySuggestionTargetBatchSql,
  selectSellerHistoryEvidenceSql,
} from "./history-category-suggestions";

/** Runs every page, as the maintenance step does across its advances. */
async function refreshAllHistoryCategorySuggestions(
  db: Parameters<typeof refreshHistoryCategorySuggestionsPage>[0],
) {
  const total = { scanned: 0, evaluated: 0, saved: 0, retired: 0 };
  let afterId: ExpenseId | null = null;
  do {
    const page = await refreshHistoryCategorySuggestionsPage(db, { afterId });
    total.scanned += page.scanned;
    total.evaluated += page.evaluated;
    total.saved += page.saved;
    total.retired += page.retired;
    afterId = page.nextAfterId;
  } while (afterId);
  return total;
}

describe("seller-history expense category suggestions", () => {
  const ctx = withTestDb();
  const context = () =>
    entityKernelContextSchema.parse({
      ...createTestRequestContext(ctx.db, {
        auth: { userId: ctx.actor.userId },
      }),
      actorContext: ctx.actor,
    });

  const makeCategory = (name: string) =>
    insertFieldsFixture(ctx.db, "spendingCategory", {
      name: `Synthetic ${name}`,
    });

  const makeVendor = (name: string) =>
    insertFieldsFixture(ctx.db, "vendor", { name: `Synthetic ${name}` });

  const makeProduct = async (
    name: string,
    spendingCategoryId: SpendingCategoryId | null,
    mode: "mapped" | "blocked" | "inherit" = spendingCategoryId
      ? "mapped"
      : "inherit",
  ) => {
    const pc = await insertFieldsFixture(ctx.db, "productCategory", {
      name: `Synthetic pc ${name}`,
    });
    if (mode !== "inherit" || spendingCategoryId) {
      await getDb(ctx.db)
        .update(productCategory)
        .set({ spendingCategoryMode: mode, spendingCategoryId })
        .where(eq(productCategory.id, pc.id));
    }
    return insertFieldsFixture(ctx.db, "product", {
      name: `Synthetic product ${name}`,
      categoryId: pc.id,
    });
  };

  const makePurchase = (vendorId: VendorId, date = "2026-06-01") =>
    createPurchaseEventRecord(ctx.db, "purchase", { vendorId, date });

  const makeLine = (
    purchaseId: PurchaseId,
    name: string,
    costDollars: number,
    values: Partial<
      Parameters<typeof createPurchaseEventRecord<"expense">>[2]
    > = {},
  ) =>
    createPurchaseEventRecord(ctx.db, "expense", {
      name: `Synthetic history ${name}`,
      date: "2026-06-01",
      cost: nullableWholeCentToMinor(costDollars),
      costType: "materials",
      trade: "other",
      lineKind: "principal",
      future: false,
      purchaseId,
      ...values,
    });

  async function saveModelAnswer(
    expenseId: ExpenseId,
    value: string | null,
    outcome: "pick" | "guess" | "none",
    confidence: number | null,
    at?: Date,
  ) {
    await getDb(ctx.db)
      .insert(answer)
      .values({
        inputHash: `synthetic:model:${crypto.randomUUID()}`,
        feature: FIELD_SUGGESTION_FEATURE.feature,
        producer: answerProducer.enum.model,
        promptVersion: FIELD_SUGGESTION_FEATURE.promptVersion,
        model: "synthetic-model",
        field: "spendingCategoryId",
        recordKey: `expense:${expenseId}`,
        output: {
          proposal: value
            ? { value, label: null, confidence, runnerUp: null }
            : null,
          outcome,
        },
        ...(at ? { createdAt: at } : {}),
      });
  }

  async function vetoCategory(expenseId: ExpenseId, categoryId: string) {
    await getDb(ctx.db)
      .insert(decision)
      .values({
        channel: "veto",
        subject: `expense:${expenseId}`,
        slot: `spendingCategoryId:${categoryId}`,
        field: "spendingCategoryId",
        kind: "veto",
        value: categoryId,
        actorKind: "member",
        actorId: ctx.actor.userId,
      });
  }

  async function effective(id: ExpenseId) {
    const rows = await unwrapDb(ctx.db).execute(
      sql`SELECT ${effectiveExpenseSpendingCategorySql("e")} AS category,
        ${expenseSpendingCategoryResolutionSql("e")}->>'categoryId' AS explained,
        bulk."spendingCategoryId" AS bulk, bulk.suggested
        FROM "Expense" e JOIN (${effectiveExpenseSpendingCategoriesSql(sql`"Expense"`)}) bulk ON bulk."expenseId"=e.id
        WHERE e.id=${id}`,
      "objects",
    );
    const row = z
      .object({
        category: z.string().nullable(),
        explained: z.string().nullable(),
        bulk: z.string().nullable(),
        suggested: z.boolean(),
      })
      .parse(rows[0]);
    expect(row.explained).toBe(row.category);
    expect(row.bulk).toBe(row.category);
    return { category: row.category, suggested: row.suggested };
  }

  async function countHistoryAnswers(expenseId?: ExpenseId) {
    const rows = await unwrapDb(ctx.db).execute(
      sql`SELECT count(*)::int AS total FROM "Answer"
        WHERE feature = ${HISTORY_CATEGORY_SUGGESTION_FEATURE}
          AND producer = ${answerProducer.enum.source}
          ${expenseId ? sql`AND "recordKey" = ${`expense:${expenseId}`}` : sql``}`,
      "objects",
    );
    return z.object({ total: z.number() }).parse(rows[0]).total;
  }

  it("never uses suggestion or vendor-default categories as evidence, and stays idempotent across runs", async () => {
    const catA = await makeCategory("alpha");
    const catVendor = await makeCategory("vendor default");

    // Two undecided lines at Seller 1, one with an AI pick and one without.
    // Neither may ever feed the other.
    const seller1 = await makeVendor("seller one");
    const p1 = await makePurchase(seller1.id, "2026-06-01");
    const p2 = await makePurchase(seller1.id, "2026-06-02");
    const line1 = await makeLine(p1.id, "undecided one", 40);
    const line2 = await makeLine(p2.id, "undecided two", 40);
    await saveModelAnswer(line1.id, catA.id, "pick", 0.92);

    // Seller 2 has single_category vendor default + an itemized product line whose
    // ProductCategory is unmapped (so its decided category comes ONLY from merchant).
    // Even if we switch the vendor back or add an unmapped line, merchant-rung
    // categories must never serve as evidence.
    const seller2 = await makeVendor("seller two");
    await getDb(ctx.db)
      .update(vendorTable)
      .set({
        spendingProfile: vendorSpendingProfile.enum.food_retail,
        defaultSpendingCategoryId: catVendor.id,
      })
      .where(eq(vendorTable.id, seller2.id));
    const unmappedProduct = await makeProduct("unmapped item", null, "inherit");
    const p3 = await makePurchase(seller2.id, "2026-06-01");
    await makeLine(p3.id, "merchant only item", 30, {
      productId: unmappedProduct.id,
    });
    // Non-food product with explicit unmapped category on a food_retail vendor:
    // its product has a categoryId (so merchant_eligible is false), leaving it undecided.
    const nonFoodUnmapped = await makeProduct("nonfood", null, "inherit");
    const p4 = await makePurchase(seller2.id, "2026-06-02");
    const targetAtSeller2 = await makeLine(p4.id, "target at seller2", 30, {
      productId: nonFoodUnmapped.id,
    });

    const first = await refreshAllHistoryCategorySuggestions(ctx.db);
    expect(first.saved).toBe(0);
    expect(await effective(line2.id)).toEqual({
      category: null,
      suggested: false,
    });
    expect(await effective(targetAtSeller2.id)).toEqual({
      category: null,
      suggested: false,
    });

    // Running a second time produces the exact same result and writes zero rows.
    const second = await refreshAllHistoryCategorySuggestions(ctx.db);
    expect(second.saved).toBe(0);
    expect(await countHistoryAnswers()).toBe(0);
  });

  it("weighs set lines 3x itemized orders, picks dominant itemized category, and writes zero rows on an unchanged second pass", async () => {
    const catItemized = await makeCategory("itemized");
    const catSet = await makeCategory("set override");
    const catMinor = await makeCategory("minor itemized");
    const vendor = await makeVendor("mixed mart");

    // Itemized order: $70 in catItemized + $20 in catMinor -> dominant is catItemized, amount $90, weight 1.
    const prodMain = await makeProduct("main", catItemized.id);
    const prodMinor = await makeProduct("minor", catMinor.id);
    const pItemized = await makePurchase(vendor.id, "2026-06-01");
    await makeLine(pItemized.id, "item main", 70, { productId: prodMain.id });
    await makeLine(pItemized.id, "item minor", 20, { productId: prodMinor.id });

    // Set line (no Product, explicit category): $90 in catSet, weight 3.
    const pSet = await makePurchase(vendor.id, "2026-06-01");
    await makeLine(pSet.id, "corrected order", 90, {
      spendingCategoryId: catSet.id,
    });

    // Target undecided line: $90 on 2026-06-01 -> catSet gets 3/4 * 8/9 = 2/3, catItemized is runner-up (2/9).
    const pTarget = await makePurchase(vendor.id, "2026-06-01");
    const target = await makeLine(pTarget.id, "unknown order", 90);

    const run1 = await refreshAllHistoryCategorySuggestions(ctx.db);
    expect(run1.saved).toBe(1);
    expect(await countHistoryAnswers(target.id)).toBe(1);
    expect(await effective(target.id)).toEqual({
      category: catSet.id,
      suggested: true,
    });

    // Inspect stored Answer shape and runner-up.
    const storedRows = await unwrapDb(ctx.db).execute(
      sql`SELECT producer, feature, model, "costMicros", output
        FROM "Answer" WHERE "recordKey" = ${`expense:${target.id}`}`,
      "objects",
    );
    expect(storedRows).toHaveLength(1);
    const stored = z
      .object({
        producer: z.string(),
        feature: z.string(),
        model: z.null(),
        costMicros: z.null(),
        output: z.object({
          outcome: z.literal("guess"),
          evidenceCount: z.literal(2),
          proposal: z.object({
            value: z.string(),
            confidence: z.number(),
            runnerUp: z.object({
              value: z.string(),
              confidence: z.number(),
            }),
          }),
        }),
      })
      .parse(storedRows[0]);
    expect(stored.producer).toBe(answerProducer.enum.source);
    expect(stored.feature).toBe(HISTORY_CATEGORY_SUGGESTION_FEATURE);
    expect(stored.output.proposal.value).toBe(catSet.id);
    expect(stored.output.proposal.confidence).toBeCloseTo(2 / 3, 6);
    expect(stored.output.proposal.runnerUp.value).toBe(catItemized.id);
    expect(stored.output.proposal.runnerUp.confidence).toBeCloseTo(2 / 9, 6);

    // Unchanged second pass writes zero rows and queues zero dirty targets.
    await getDb(ctx.db).execute(sql`DELETE FROM "DerivedDirtyTarget"`);
    const run2 = await refreshAllHistoryCategorySuggestions(ctx.db);
    expect(run2.saved).toBe(0);
    expect(await countHistoryAnswers(target.id)).toBe(1);
    const dirtyAfter = await unwrapDb(ctx.db).execute(
      sql`SELECT count(*)::int AS total FROM "DerivedDirtyTarget"`,
      "objects",
    );
    expect(z.object({ total: z.number() }).parse(dirtyAfter[0]).total).toBe(0);

    // Field explanation says past orders at this seller, with probability and order count, never AI.
    const explained = await explainField(context(), {
      entityKind: "expense",
      entityId: parseShortcodeFor("expense", target.shortcode),
      field: "spendingCategoryId",
      surface: "detail",
    });
    const text = JSON.stringify(explained);
    expect(text).toContain("Past orders at this seller");
    expect(text).toContain("67%");
    expect(text).toContain("2 past orders");
    expect(text).not.toMatch(/\bAI\b/u);

    // Quality check stays open on suggested line; Infra > Decisions coverage ignores history answers.
    await publishQualityFixtures(ctx.db, "expense");
    const quality = await explainField(context(), {
      entityKind: "expense",
      entityId: parseShortcodeFor("expense", target.shortcode),
      field: "dataQuality",
      surface: "detail",
    });
    expect(quality.qualityBreakdown?.checks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          check: "expense_spending_category",
          state: "gap",
        }),
      ]),
    );
    const coverage = await readDecisionCoverage(ctx.db);
    const expenseCoverage = coverage.find(
      (row) => row.key === "expense.spendingCategoryId",
    );
    expect(expenseCoverage?.suggested ?? 0).toBe(0);
  });

  it("enforces baseline precedence: pick beats history, stronger guess wins, tie goes to history, below 0.10 stays uncategorized", async () => {
    const catHist = await makeCategory("history cat");
    const catAi = await makeCategory("ai cat");
    const vendor = await makeVendor("precedence store");

    // 1 past order -> history probability = 0.80.
    const pPast = await makePurchase(vendor.id, "2026-06-01");
    await makeLine(pPast.id, "past", 50, { spendingCategoryId: catHist.id });

    // (1) Model pick (even lower confidence 0.40) beats history.
    const pPick = await makePurchase(vendor.id, "2026-06-02");
    const withPick = await makeLine(pPick.id, "with pick", 50);
    await saveModelAnswer(withPick.id, catAi.id, "pick", 0.4);

    // (2) Model guess 0.90 beats history 0.80.
    const pStrongAi = await makePurchase(vendor.id, "2026-06-02");
    const withStrongAi = await makeLine(pStrongAi.id, "strong ai", 50);
    await saveModelAnswer(withStrongAi.id, catAi.id, "guess", 0.9);

    // (3) Model guess 0.60 loses to history 0.80.
    const pWeakAi = await makePurchase(vendor.id, "2026-06-02");
    const withWeakAi = await makeLine(pWeakAi.id, "weak ai", 50);
    await saveModelAnswer(withWeakAi.id, catAi.id, "guess", 0.6);

    // (4) Exact tie (0.80 vs 0.80) goes to history.
    const pTie = await makePurchase(vendor.id, "2026-06-02");
    const withTie = await makeLine(pTie.id, "tie", 50);
    await saveModelAnswer(withTie.id, catAi.id, "guess", 0.8);

    // (5) Model "none" after an earlier "pick": latest model answer is "none", so history applies.
    const pRetiredPick = await makePurchase(vendor.id, "2026-06-02");
    const withRetiredPick = await makeLine(pRetiredPick.id, "retired pick", 50);
    await saveModelAnswer(
      withRetiredPick.id,
      catAi.id,
      "pick",
      0.95,
      new Date("2026-06-02T00:00:00Z"),
    );
    await saveModelAnswer(
      withRetiredPick.id,
      null,
      "none",
      null,
      new Date("2026-06-03T00:00:00Z"),
    );

    const run = await refreshAllHistoryCategorySuggestions(ctx.db);
    // The pick's line gets a history answer too, ready if the pick is vetoed.
    expect(run.saved).toBe(5);
    expect(await countHistoryAnswers(withPick.id)).toBe(1);

    expect(await effective(withPick.id)).toEqual({
      category: catAi.id,
      suggested: true,
    });
    expect(await effective(withStrongAi.id)).toEqual({
      category: catAi.id,
      suggested: true,
    });
    expect(await effective(withWeakAi.id)).toEqual({
      category: catHist.id,
      suggested: true,
    });
    expect(await effective(withTie.id)).toEqual({
      category: catHist.id,
      suggested: true,
    });
    expect(await effective(withRetiredPick.id)).toEqual({
      category: catHist.id,
      suggested: true,
    });

    // (6) Below 0.10 stays uncategorized: construct a seller with 10 distinct categories
    // (1 point each at equal amount/date => each category has 0.1 * 10/10.25 = 0.09756 < 0.10).
    const dilutedVendor = await makeVendor("diluted mart");
    for (let i = 0; i < 10; i++) {
      const cat = await makeCategory(`diluted ${i}`);
      const p = await makePurchase(dilutedVendor.id, "2026-06-01");
      await makeLine(p.id, `d-${i}`, 50, { spendingCategoryId: cat.id });
    }
    const pDilutedTarget = await makePurchase(dilutedVendor.id, "2026-06-01");
    const dilutedTarget = await makeLine(
      pDilutedTarget.id,
      "diluted target",
      50,
    );

    await refreshAllHistoryCategorySuggestions(ctx.db);
    expect(await countHistoryAnswers(dilutedTarget.id)).toBe(1);
    const dilutedConfidence = await unwrapDb(ctx.db).execute(
      sql`SELECT (output->'proposal'->>'confidence')::double precision AS conf
        FROM "Answer" WHERE "recordKey" = ${`expense:${dilutedTarget.id}`}`,
      "objects",
    );
    expect(
      z.object({ conf: z.number() }).parse(dilutedConfidence[0]).conf,
    ).toBeLessThan(BASELINE_GUESS_PROBABILITY);
    expect(await effective(dilutedTarget.id)).toEqual({
      category: null,
      suggested: false,
    });
  });

  it("handles vetoes, category merges, group-only categories, and vendor merges", async () => {
    const catPrimary = await makeCategory("primary");
    const catSecondary = await makeCategory("secondary");
    const catMergedAway = await makeCategory("merged away");
    const catGroup = await makeCategory("group only");
    await getDb(ctx.db)
      .update(spendingCategory)
      .set({ groupOnly: true })
      .where(eq(spendingCategory.id, catGroup.id));

    const vendorKeep = await makeVendor("vendor keep");
    const vendorOld = await makeVendor("vendor absorbed");

    // Past order on vendorOld in catMergedAway (later merged into catPrimary).
    const pOld = await makePurchase(vendorOld.id, "2026-06-01");
    await makeLine(pOld.id, "old order", 40, {
      spendingCategoryId: catMergedAway.id,
    });

    // Past order on vendorKeep in catGroup (kept in T, dropped from candidates)
    // and one in catSecondary.
    const pGroup = await makePurchase(vendorKeep.id, "2026-06-01");
    await makeLine(pGroup.id, "group order", 40, {
      spendingCategoryId: catGroup.id,
    });
    const pSec = await makePurchase(vendorKeep.id, "2026-06-01");
    await makeLine(pSec.id, "sec order", 40, {
      spendingCategoryId: catSecondary.id,
    });

    // Merge vendorOld -> vendorKeep and catMergedAway -> catPrimary.
    await executeEntity(context(), {
      action: "merge",
      entity: "vendor",
      data: {
        keepId: vendorKeep.shortcode,
        mergeIds: [vendorOld.shortcode],
      },
    });
    const mergeRequest = {
      action: "spendingCategoryMerge" as const,
      keepId: parseShortcodeFor("spendingCategory", catPrimary.shortcode),
      mergeIds: [
        parseShortcodeFor("spendingCategory", catMergedAway.shortcode),
      ],
    };
    const preview = await previewSpendingClassificationReview(
      ctx.db,
      mergeRequest,
    );
    await applySpendingClassificationReview(context(), {
      request: mergeRequest,
      fingerprint: preview.fingerprint,
    });

    const pTarget = await makePurchase(vendorKeep.id, "2026-06-01");
    const target = await makeLine(pTarget.id, "merged target", 40);
    // Veto catMergedAway (merged into catPrimary) -> catPrimary must be excluded from candidates,
    // leaving catSecondary as the winner with probability (1/3) * (3 / 3.25) = 4/13!
    await vetoCategory(target.id, catMergedAway.id);

    await refreshAllHistoryCategorySuggestions(ctx.db);
    expect(await effective(target.id)).toEqual({
      category: catSecondary.id,
      suggested: true,
    });
    const rows = await unwrapDb(ctx.db).execute(
      sql`SELECT (output->'proposal'->>'confidence')::double precision AS conf
        FROM "Answer" WHERE "recordKey" = ${`expense:${target.id}`}`,
      "objects",
    );
    expect(z.object({ conf: z.number() }).parse(rows[0]).conf).toBeCloseTo(
      4 / 13,
      6,
    );
  });

  it("stops updating once a person sets a category, and retires guesses with share refresh when evidence disappears", async () => {
    const catA = await makeCategory("retire a");
    const catB = await makeCategory("retire b");
    const vendor = await makeVendor("retire shop");

    const pEvidence = await makePurchase(vendor.id, "2026-06-01");
    const evidenceLine = await makeLine(pEvidence.id, "evidence", 60, {
      spendingCategoryId: catA.id,
    });

    const pDecidedLater = await makePurchase(vendor.id, "2026-06-02");
    const decidedLater = await makeLine(pDecidedLater.id, "decided later", 60);

    const pRetire = await makePurchase(vendor.id, "2026-06-03");
    const retireTarget = await makeLine(pRetire.id, "retire target", 60);

    await refreshAllHistoryCategorySuggestions(ctx.db);
    await drainFixtureDerivedWrites(ctx.db);

    expect(await effective(decidedLater.id)).toEqual({
      category: catA.id,
      suggested: true,
    });
    expect(await effective(retireTarget.id)).toEqual({
      category: catA.id,
      suggested: true,
    });

    // Person sets a category on decidedLater -> never touched again.
    await updatePurchaseEventRecords(
      ctx.db,
      "expense",
      [{ id: decidedLater.id, values: { spendingCategoryId: catB.id } }],
      ctx.actor,
    );
    const decidedCountBefore = await countHistoryAnswers(decidedLater.id);

    // Delete the evidence line: decidedLater, now set by a person, stays untouched.
    await getDb(ctx.db)
      .update(expenseTable)
      .set({ deletedAt: new Date() })
      .where(eq(expenseTable.id, evidenceLine.id));
    const runMid = await refreshAllHistoryCategorySuggestions(ctx.db);
    expect(await countHistoryAnswers(decidedLater.id)).toBe(decidedCountBefore);
    // retireTarget still sees decidedLater as catB now -> switches from catA to catB!
    expect(runMid.saved).toBe(1);
    expect(await effective(retireTarget.id)).toEqual({
      category: catB.id,
      suggested: true,
    });

    // Now delete decidedLater too -> retireTarget has ZERO evidence and must retire to "none"!
    await getDb(ctx.db)
      .update(expenseTable)
      .set({ deletedAt: new Date() })
      .where(eq(expenseTable.id, decidedLater.id));

    const runRetire = await refreshAllHistoryCategorySuggestions(ctx.db);
    expect(runRetire.saved).toBe(1);
    expect(runRetire.retired).toBe(1);
    await drainFixtureDerivedWrites(ctx.db);

    expect(await effective(retireTarget.id)).toEqual({
      category: null,
      suggested: false,
    });
    // Stored ExpenseShare must have refreshed back to NULL.
    const shareRows = await unwrapDb(ctx.db).execute(
      sql`SELECT "spendingCategoryId" FROM "ExpenseShare"
        WHERE "expenseId" = ${retireTarget.id}`,
      "objects",
    );
    expect(shareRows).toEqual([{ spendingCategoryId: null }]);
  });

  it("falls back to history when the AI pick is vetoed, and retires the guess of a line that leaves its seller", async () => {
    const catAi = await makeCategory("vetoed pick");
    const catHist = await makeCategory("fallback");
    const vendor = await makeVendor("fallback shop");
    const past = await makePurchase(vendor.id);
    await makeLine(past.id, "past", 50, { spendingCategoryId: catHist.id });
    const purchase = await makePurchase(vendor.id);
    const target = await makeLine(purchase.id, "vetoed pick", 50);
    await saveModelAnswer(target.id, catAi.id, "pick", 0.95);
    await vetoCategory(target.id, catAi.id);

    await refreshAllHistoryCategorySuggestions(ctx.db);
    expect(await effective(target.id)).toEqual({
      category: catHist.id,
      suggested: true,
    });

    await updatePurchaseEventRecords(
      ctx.db,
      "expense",
      [{ id: target.id, values: { purchaseId: null } }],
      ctx.actor,
    );
    const run = await refreshAllHistoryCategorySuggestions(ctx.db);
    expect(run.retired).toBe(1);
    expect(await effective(target.id)).toEqual({
      category: null,
      suggested: false,
    });
  });

  it("skips seller-history guesses for payment-app sellers and retires existing ones while keeping merchant sellers", async () => {
    const catPast = await makeCategory("payment app past");

    const venmo = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Venmo",
    });
    const absorbedIntoVenmo = await makeVendor("absorbed payment app");
    await executeEntity(context(), {
      action: "merge",
      entity: "vendor",
      data: {
        keepId: venmo.shortcode,
        mergeIds: [absorbedIntoVenmo.shortcode],
      },
    });

    const ordinaryVendor = await makeVendor("ordinary shop");
    const paypalNamedVendor = await insertFieldsFixture(ctx.db, "vendor", {
      name: "PayPal *Synthetic Roasters",
    });
    const ppPrefixVendor = await insertFieldsFixture(ctx.db, "vendor", {
      name: "PP*Synthetic Market",
    });

    // Categorized past orders at each seller.
    for (const vendor of [
      venmo,
      ordinaryVendor,
      paypalNamedVendor,
      ppPrefixVendor,
    ]) {
      const past = await makePurchase(vendor.id, "2026-06-01");
      await makeLine(past.id, `past ${vendor.name}`, 45, {
        spendingCategoryId: catPast.id,
      });
    }

    // Undecided targets at the payment app (fresh, merged-vendor, and stale with saved guess).
    const venmoFresh = await makeLine(
      (await makePurchase(venmo.id, "2026-06-02")).id,
      "venmo fresh",
      45,
    );
    const venmoMergedTarget = await makeLine(
      (await makePurchase(absorbedIntoVenmo.id, "2026-06-02")).id,
      "venmo merged",
      45,
    );
    const venmoStale = await makeLine(
      (await makePurchase(venmo.id, "2026-06-02")).id,
      "venmo stale",
      45,
    );
    await getDb(ctx.db)
      .insert(answer)
      .values({
        inputHash: `synthetic:history:${crypto.randomUUID()}`,
        feature: HISTORY_CATEGORY_SUGGESTION_FEATURE,
        producer: answerProducer.enum.source,
        promptVersion: HISTORY_CATEGORY_SUGGESTION_PROMPT_VERSION,
        field: "spendingCategoryId",
        recordKey: `expense:${venmoStale.id}`,
        output: {
          outcome: "guess",
          evidenceCount: 1,
          proposal: {
            value: catPast.id,
            label: null,
            confidence: 0.95,
            runnerUp: null,
          },
        },
      });

    // Undecided targets at the ordinary seller and merchants naming a payment app.
    const ordinaryTarget = await makeLine(
      (await makePurchase(ordinaryVendor.id, "2026-06-02")).id,
      "ordinary target",
      45,
    );
    const paypalNamedTarget = await makeLine(
      (await makePurchase(paypalNamedVendor.id, "2026-06-02")).id,
      "paypal named target",
      45,
    );
    const ppPrefixTarget = await makeLine(
      (await makePurchase(ppPrefixVendor.id, "2026-06-02")).id,
      "pp prefix target",
      45,
    );

    expect(await effective(venmoStale.id)).toEqual({
      category: catPast.id,
      suggested: true,
    });

    const run = await refreshAllHistoryCategorySuggestions(ctx.db);
    await drainFixtureDerivedWrites(ctx.db);

    expect(run.retired).toBe(1);
    expect(run.saved).toBe(4);
    expect(await countHistoryAnswers(venmoFresh.id)).toBe(0);
    expect(await countHistoryAnswers(venmoMergedTarget.id)).toBe(0);
    expect(await countHistoryAnswers(venmoStale.id)).toBe(2);

    expect(await effective(venmoFresh.id)).toEqual({
      category: null,
      suggested: false,
    });
    expect(await effective(venmoMergedTarget.id)).toEqual({
      category: null,
      suggested: false,
    });
    expect(await effective(venmoStale.id)).toEqual({
      category: null,
      suggested: false,
    });
    expect(await effective(ordinaryTarget.id)).toEqual({
      category: catPast.id,
      suggested: true,
    });
    expect(await effective(paypalNamedTarget.id)).toEqual({
      category: catPast.id,
      suggested: true,
    });
    expect(await effective(ppPrefixTarget.id)).toEqual({
      category: catPast.id,
      suggested: true,
    });

    const second = await refreshAllHistoryCategorySuggestions(ctx.db);
    expect(second.saved).toBe(0);
    expect(second.retired).toBe(0);
  });

  it("does not read a restaurant's default category as evidence", async () => {
    const catVendor = await makeCategory("restaurant default");
    const vendor = await makeVendor("restaurant");
    await getDb(ctx.db)
      .update(vendorTable)
      .set({
        spendingProfile: vendorSpendingProfile.enum.restaurant,
        defaultSpendingCategoryId: catVendor.id,
      })
      .where(eq(vendorTable.id, vendor.id));
    const food = await makeProduct("dish", null);
    await getDb(ctx.db)
      .update(productCategory)
      .set({
        parentId: sql`(SELECT id FROM "ProductCategory" WHERE feature = ${productCategoryFeature.enum.food} AND "deletedAt" IS NULL)`,
      })
      .where(
        sql`${productCategory.id} = (SELECT "categoryId" FROM "Product" WHERE id = ${food.id})`,
      );
    const meal = await makePurchase(vendor.id);
    const dish = await makeLine(meal.id, "dish", 30, { productId: food.id });
    expect((await effective(dish.id)).category).toBe(catVendor.id);

    const other = await makeProduct("souvenir", null);
    const visit = await makePurchase(vendor.id);
    const target = await makeLine(visit.id, "souvenir", 30, {
      productId: other.id,
    });
    await refreshAllHistoryCategorySuggestions(ctx.db);
    expect(await effective(target.id)).toEqual({
      category: null,
      suggested: false,
    });
  });

  it("handles refunds, negative amounts, and conserves total money across principal and adjustments", async () => {
    const catA = await makeCategory("refund cat");
    const catDecided = await makeCategory("decided cat");
    const vendor = await makeVendor("refund vendor");

    // Past refund set line (-$45) counts as positive magnitude 4500 cents.
    const pRefundEv = await makePurchase(vendor.id, "2026-06-01");
    await makeLine(pRefundEv.id, "past refund", -45, {
      spendingCategoryId: catA.id,
    });

    // Cancelling itemized order (+$30 and -$30) has 0 net total -> skipped!
    const prodA = await makeProduct("zero cancel", catDecided.id);
    const pZero = await makePurchase(vendor.id, "2026-06-01");
    await makeLine(pZero.id, "buy", 30, { productId: prodA.id });
    await makeLine(pZero.id, "return", -30, { productId: prodA.id });

    // Target purchase: decided $25 + undecided $45 + tax $7 + refund -$10 -> net $67.
    const pTarget = await makePurchase(vendor.id, "2026-06-02");
    await makeLine(pTarget.id, "decided", 25, {
      spendingCategoryId: catDecided.id,
    });
    const undecided = await makeLine(pTarget.id, "undecided", 45);
    await makeLine(pTarget.id, "tax", 7, { lineKind: "tax" });
    const negUndecided = await makeLine(pTarget.id, "refund", -10);

    await drainFixtureDerivedWrites(ctx.db);
    const analyzeInput = {
      rowDimension: "spendingCategory" as const,
      filters: {},
      comparison: "none" as const,
      spendingCategoryRollup: "none" as const,
    };
    const before = await expenseAnalyzeWorkflow(ctx.db, analyzeInput);
    expect(before.status).toBe("ready");
    if (before.status !== "ready") throw new Error("Expected ready analysis");
    const totalBefore = before.totals.scope.current.net;

    await refreshAllHistoryCategorySuggestions(ctx.db);
    await drainFixtureDerivedWrites(ctx.db);

    expect(await effective(undecided.id)).toEqual({
      category: catA.id,
      suggested: true,
    });
    expect(await effective(negUndecided.id)).toEqual({
      category: catA.id,
      suggested: true,
    });

    const after = await expenseAnalyzeWorkflow(ctx.db, analyzeInput);
    expect(after.status).toBe("ready");
    if (after.status !== "ready") throw new Error("Expected ready analysis");
    expect(after.totals.scope.current.net).toBeCloseTo(totalBefore, 6);
    // -45 (past refund) + 30 - 30 (cancelling order) + 25 + 45 + 7 - 10 (target purchase) = 22.
    expect(totalBefore).toBeCloseTo(22, 6);
  });

  it("runs as a bounded step inside the daily maintenance Run", async () => {
    const queue = captureBackgroundQueue();
    try {
      const cat = await makeCategory("maint cat");
      const vendor = await makeVendor("maint shop");
      const pPast = await makePurchase(vendor.id, "2026-06-01");
      await makeLine(pPast.id, "past", 35, { spendingCategoryId: cat.id });
      const pTarget = await makePurchase(vendor.id, "2026-06-02");
      const target = await makeLine(pTarget.id, "target", 35);

      const launched = await launchMaintenanceRun(ctx.db, ctx.actor, "manual");
      const [runRow] = await getDb(ctx.db)
        .select()
        .from(runTable)
        .where(eq(runTable.shortcode, launched.runId));
      expect(runRow).toBeDefined();
      const attempt = z
        .object({ attempt: z.number() })
        .parse(runRow!.progress).attempt;
      const plan: StepPlan = [
        {
          declaration: runStepDeclaration("maintenance", "category-history")!,
          driver: maintenanceStepDrivers()["category-history"],
        },
      ];

      for (let i = 0; i < 30; i++) {
        const result = await withTestRunExecution(
          ctx.db,
          runRow!.id,
          () => advanceStepRun(ctx.db, { runId: runRow!.id, attempt }, plan),
          { generation: attempt },
        );
        if (result.kind !== "continue") break;
      }

      expect(await effective(target.id)).toEqual({
        category: cat.id,
        suggested: true,
      });
    } finally {
      queue.restore();
    }
  });

  it("EXPLAINs the set-based batch queries cleanly on ~10,000 synthetic expenses", async () => {
    const db = getDb(ctx.db);
    const catA = await makeCategory("scale a");
    const catB = await makeCategory("scale b");

    // Seed 200 synthetic vendors, 5,000 purchases, 10,000 expenses (5,000 set lines + 5,000 undecided).
    const costTypeMaterials = "materials";
    await db.execute(sql`
      WITH new_vendors AS (
        INSERT INTO "Vendor" (id, shortcode, name, "spendingProfile")
        SELECT
          gen_random_uuid(),
          'VEN-' || lpad(n::text, 6, '0'),
          'Synthetic Vendor ' || n,
          ${vendorSpendingProfile.enum.unspecified}
        FROM generate_series(1, 200) n
        RETURNING id, shortcode
      ),
      numbered_vendors AS (
        SELECT id, shortcode, row_number() OVER (ORDER BY shortcode) AS rn
        FROM new_vendors
      ),
      vendor_entities AS (
        INSERT INTO "Entity" (id, kind, shortcode)
        SELECT id, ${entitySchema.enum.vendor}, shortcode FROM numbered_vendors
      ),
      new_purchases AS (
        INSERT INTO "Purchase" (id, shortcode, "vendorId", date)
        SELECT
          gen_random_uuid(),
          'PUR-' || lpad(n::text, 6, '0'),
          v.id,
          DATE '2025-01-01' + (n % 500)
        FROM generate_series(1, 5000) n
        JOIN numbered_vendors v ON v.rn = ((n - 1) % 200) + 1
        RETURNING id, shortcode, "vendorId", date
      ),
      numbered_purchases AS (
        SELECT id, shortcode, "vendorId", date, row_number() OVER (ORDER BY shortcode) AS rn
        FROM new_purchases
      ),
      purchase_entities AS (
        INSERT INTO "Entity" (id, kind, shortcode)
        SELECT id, ${entitySchema.enum.purchase}, shortcode FROM numbered_purchases
      ),
      new_expenses AS (
        INSERT INTO "Expense" (
          id, shortcode, name, "costMinor", date, "lineKind", "costType",
          future, "purchaseId", "spendingCategoryId"
        )
        SELECT
          gen_random_uuid(),
          'EXP-' || lpad(((p.rn - 1) * 2 + s.slot)::text, 6, '0'),
          'Synthetic scale line ' || p.rn || '-' || s.slot,
          (1000 + ((p.rn * 37 + s.slot * 113) % 9000))::bigint,
          p.date,
          ${expenseLineKindSchema.enum.principal},
          ${costTypeMaterials},
          false,
          p.id,
          CASE
            WHEN p.rn <= 2500 THEN CASE WHEN (p.rn + s.slot) % 2 = 0 THEN ${catA.id}::uuid ELSE ${catB.id}::uuid END
            ELSE NULL
          END
        FROM numbered_purchases p
        CROSS JOIN (VALUES (1), (2)) AS s(slot)
        RETURNING id, shortcode
      )
      INSERT INTO "Entity" (id, kind, shortcode)
      SELECT id, ${entitySchema.enum.expense}, shortcode FROM new_expenses`);
    await db.execute(sql`ANALYZE`);

    const targetExplain = await unwrapDb(ctx.db).execute(
      sql`EXPLAIN (ANALYZE, FORMAT JSON) ${selectHistorySuggestionTargetBatchSql(null, 500)}`,
      "objects",
    );
    const targetPlan = z
      .array(
        z.object({
          "Execution Time": z.number(),
          "Planning Time": z.number(),
        }),
      )
      .parse(targetExplain[0]?.["QUERY PLAN"])[0]!;

    const sampleVendors = await unwrapDb(ctx.db).execute(
      sql`SELECT DISTINCT p."vendorId"::text AS id
        FROM (${selectHistorySuggestionTargetBatchSql(null, 500)}) b
        JOIN "Purchase" p ON p.id = b."purchaseId"
        WHERE b."purchaseId" IS NOT NULL`,
      "objects",
    );
    const vendorIds = z
      .array(z.object({ id: z.string() }))
      .parse(sampleVendors)
      .map((row) => row.id);

    const evidenceExplain = await unwrapDb(ctx.db).execute(
      sql`EXPLAIN (ANALYZE, FORMAT JSON) ${selectSellerHistoryEvidenceSql(vendorIds)}`,
      "objects",
    );
    const evidencePlan = z
      .array(
        z.object({
          "Execution Time": z.number(),
          "Planning Time": z.number(),
        }),
      )
      .parse(evidenceExplain[0]?.["QUERY PLAN"])[0]!;

    const pageStart = performance.now();
    const firstPage = await refreshHistoryCategorySuggestionsPage(ctx.db);
    const pageMs = performance.now() - pageStart;

    // Report timings in test output for inspection and assert sane bounds.
    console.info(
      `[EXPLAIN 10k expenses] targetBatch=${targetPlan["Execution Time"].toFixed(2)}ms ` +
        `evidenceBatch(${vendorIds.length} vendors)=${evidencePlan["Execution Time"].toFixed(2)}ms ` +
        `fullPage=${pageMs.toFixed(2)}ms saved=${firstPage.saved}`,
    );

    expect(firstPage.scanned).toBe(2_500);
    expect(firstPage.saved).toBeGreaterThan(0);
    expect(firstPage.nextAfterId).not.toBeNull();
    expect(targetPlan["Execution Time"]).toBeLessThan(2_000);
    expect(evidencePlan["Execution Time"]).toBeLessThan(2_000);
  });

  it("visits each expense once across pages, with multiple vendors, refunds, deleted records, future expenses and vendorless lines", async () => {
    const catA = await makeCategory("paged a");
    const catB = await makeCategory("paged b");
    const vendorA = await makeVendor("paged vendor a");
    const vendorB = await makeVendor("paged vendor b");

    // Seed strong history for both vendors + a soft-deleted and future expense that must be ignored.
    const histA = await makePurchase(vendorA.id, "2026-05-01");
    await makeLine(histA.id, "hist a", 40, { spendingCategoryId: catA.id });
    const histB = await makePurchase(vendorB.id, "2026-05-02");
    await makeLine(histB.id, "hist b", 50, { spendingCategoryId: catB.id });
    await makeLine(histB.id, "future b", 50, {
      spendingCategoryId: catA.id,
      future: true,
    });

    // Undecided targets spread across vendorA, vendorB, a refund, and a vendorless expense.
    const pA1 = await makePurchase(vendorA.id, "2026-06-01");
    const tA1 = await makeLine(pA1.id, "target a1", 40);
    const pA2 = await makePurchase(vendorA.id, "2026-06-02");
    const tA2 = await makeLine(pA2.id, "target a2 refund", -40);
    const pB1 = await makePurchase(vendorB.id, "2026-06-03");
    const tB1 = await makeLine(pB1.id, "target b1", 50);
    const pB2 = await makePurchase(vendorB.id, "2026-06-04");
    const tDeleted = await makeLine(pB2.id, "target deleted", 50);
    await getDb(ctx.db)
      .update(expenseTable)
      .set({ deletedAt: new Date() })
      .where(eq(expenseTable.id, tDeleted.id));
    const tVendorless = await createPurchaseEventRecord(ctx.db, "expense", {
      name: "Synthetic vendorless target",
      date: "2026-06-05",
      cost: nullableWholeCentToMinor(20),
      costType: "materials",
      trade: "other",
      lineKind: "principal",
      future: false,
    });

    // Live, current principal lines without a set category: a1, a2, b1
    // and the vendorless one. A skipped or repeated line changes the count.
    let afterId: ExpenseId | null = null;
    let pages = 0;
    let totalSaved = 0;
    let totalScanned = 0;
    do {
      const page = await refreshHistoryCategorySuggestionsPage(ctx.db, {
        afterId,
        batchSize: 2,
      });
      pages += 1;
      totalScanned += page.scanned;
      totalSaved += page.saved;
      afterId = page.nextAfterId;
      expect(pages).toBeLessThan(20);
    } while (afterId);

    expect(pages).toBeGreaterThanOrEqual(2);
    expect(totalScanned).toBe(4);
    expect(totalSaved).toBe(3);
    expect(await effective(tA1.id)).toEqual({
      category: catA.id,
      suggested: true,
    });
    expect(await effective(tA2.id)).toEqual({
      category: catA.id,
      suggested: true,
    });
    expect(await effective(tB1.id)).toEqual({
      category: catB.id,
      suggested: true,
    });
    expect(await effective(tVendorless.id)).toEqual({
      category: null,
      suggested: false,
    });
  });
});
