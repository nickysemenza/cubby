import { cashFlowProjectionInput } from "@cubby/schemas/cash-flow";
import { entityFieldModels } from "@cubby/schemas/entity-fields";
import { fieldEnvelope } from "@cubby/schemas/field-envelope";
import { fieldMatchesReset } from "@cubby/schemas/field-envelope-presentation";
import { answerProducer } from "@cubby/schemas/field-provenance";
import type { ExpenseId, SpendingCategoryId } from "@cubby/schemas/identifiers";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import type { ExpenseFilters } from "@cubby/schemas/project";
import {
  spendingCategoryMappingMode,
  vendorSpendingProfile,
} from "@cubby/schemas/spending-classification";
import { nullableWholeCentToMinor } from "@cubby/schemas/values/money";
import { eq, sql } from "drizzle-orm";
import { refreshSuggestedCategoryShares } from "tooling/db/db-migrate";
import { createRepoEntity } from "tooling/factories/repo";
import { taxonomyId } from "tooling/test/product-category-fixtures";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it, vi } from "vite-plus/test";
import { z } from "zod";

import { getCalendarRange } from "~/domains/calendar/server/repo/calendar";
import { cashFlowProjection } from "~/domains/cash-flow/server/repo/projection";
import { expenseAnalyzeWorkflow } from "~/domains/expense/server/operations/expense.server";
import { loadFinanceSuggestionContext } from "~/domains/financial-transaction/server/repo/finance-suggestion-context";
import {
  createPurchaseEventRecord,
  updatePurchaseEventRecords,
} from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import { executePlotQuery } from "~/domains/plot/server/engine";
import {
  applySpendingClassificationReview,
  previewSpendingClassificationReview,
} from "~/domains/spending-category/server/repo/spending-classification-review";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { runFieldFillJob } from "~/server/ai/fields/fill-job";
import { readDecisionRedundancy } from "~/server/ai/fields/repo/decision-redundancy";
import { describeFieldOrigin } from "~/server/ai/fields/repo/field-origin";
import { FIELD_SUGGESTION_FEATURE } from "~/server/ai/policy/features";
import { getDb, unwrapDb } from "~/server/db/helpers/core";
import {
  expense as expenseTable,
  productCategory,
  spendingCategory,
  vendor as vendorTable,
} from "~/server/db/schema";
import { answer, decision } from "~/server/db/tables/field-provenance";
import { entityKernelContextSchema } from "~/server/entity-kernel/adapter";
import { executeEntity } from "~/server/entity-kernel/execute";
import { getMonthlyExpenseSpend } from "~/server/generic/entity-detail/repo/detail-data";
import { explainField } from "~/server/generic/field-explanation/operations/field-explanation.server";
import type { AuthenticatedOperationContext } from "~/server/operation-runtime/operation.server";
import { drainFixtureDerivedWrites } from "~/server/testing/derived-refresh";
import { publishQualityFixtures } from "~/server/testing/quality.fixtures";
import { createTestRequestContext } from "~/server/testing/request-context";

import {
  effectiveExpenseSpendingCategoriesSql,
  effectiveExpenseSpendingCategorySql,
  expenseSpendingCategoryResolutionSql,
} from "./expense-category-resolution";
import {
  loadPurchaseSpendingCategorySummaries,
  loadTransactionSpendingCategorySummaries,
} from "./expense-category-summary";
import { refreshExpenseShares } from "./expense-share-store";
import { loadExpenseSpendingAllocations } from "./expense-spending-allocation";
import { expenseFlowSankey } from "./flow-sankey";
import { expenseScaffold } from "./lookup";

const planNode = z.object({
  "Node Type": z.string(),
  "Relation Name": z.string().optional(),
  "Index Name": z.string().optional(),
  "Actual Loops": z.number(),
  "Actual Rows": z.number(),
  get Plans() {
    return z.array(planNode).optional();
  },
});

// A saved guess must fill an empty category and nothing else: it may never beat
// or hide a real decision, teach the model, or leave stored shares behind.
describe("AI suggestion as the last Expense category source", () => {
  const ctx = withTestDb();
  const context = () =>
    entityKernelContextSchema.parse({
      ...createTestRequestContext(ctx.db, {
        auth: { userId: ctx.actor.userId },
      }),
      actorContext: ctx.actor,
    });
  const proposal = (
    value: string,
    outcome = "pick",
    confidence: number | null = 0.4,
  ) => ({
    proposal: { value, label: null, confidence, runnerUp: null },
    outcome,
  });
  const category = (name: string) =>
    insertFieldsFixture(ctx.db, "spendingCategory", {
      name: `Synthetic ${name}`,
    });

  async function suggest(
    id: ExpenseId,
    value: string,
    options: {
      at?: Date;
      feature?: string;
      outcome?: string;
      confidence?: number | null;
      /** A stored output the current writer would never produce. */
      output?: z.core.util.JSONType;
    } = {},
  ) {
    await getDb(ctx.db)
      .insert(answer)
      .values({
        inputHash: `synthetic:${crypto.randomUUID()}`,
        feature: options.feature ?? FIELD_SUGGESTION_FEATURE.feature,
        producer: "model",
        promptVersion: FIELD_SUGGESTION_FEATURE.promptVersion,
        model: "synthetic-model",
        field: "spendingCategoryId",
        recordKey: `expense:${id}`,
        output:
          options.output ??
          proposal(value, options.outcome, options.confidence),
        ...(options.at ? { createdAt: options.at } : {}),
      });
  }

  async function fixture() {
    const guess = await category("guess");
    const real = await category("real");
    const mapping = await insertFieldsFixture(ctx.db, "productCategory", {
      name: "Synthetic goods",
    });
    const product = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic item",
      categoryId: mapping.id,
    });
    const vendor = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic shop",
    });
    const purchase = await createPurchaseEventRecord(ctx.db, "purchase", {
      date: "2026-09-01",
      vendorId: vendor.id,
    });
    const line = (
      name: string,
      cost: number,
      values: Partial<
        Parameters<typeof createPurchaseEventRecord<"expense">>[2]
      > = {},
    ) =>
      createPurchaseEventRecord(ctx.db, "expense", {
        name: `Synthetic suggestion ${name}`,
        date: "2026-09-01",
        cost: nullableWholeCentToMinor(cost),
        costType: "materials",
        trade: "other",
        lineKind: "principal",
        future: false,
        purchaseId: purchase.id,
        ...values,
      });
    const expense = await line("item", 60, { productId: product.id });
    return { guess, real, mapping, product, vendor, purchase, line, expense };
  }

  /** Scalar, explained and bulk reads must agree on every case. */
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

  const shares = async (id: ExpenseId) =>
    (
      await getDb(ctx.db).execute<{
        category: string | null;
        incomplete: boolean;
      }>(
        sql`SELECT "spendingCategoryId" AS category, "categoryIncomplete" AS incomplete FROM "ExpenseShare" WHERE "expenseId"=${id}`,
      )
    ).rows;
  const settle = () => drainFixtureDerivedWrites(ctx.db);
  const queued = async () =>
    (
      await getDb(ctx.db).execute<{ id: string }>(
        sql`SELECT "entityId"::text AS id FROM "DerivedDirtyTarget" WHERE compute='table:Expense'`,
      )
    ).rows.map(({ id }) => id);
  /** Forget pending refreshes, so the next read serves stored shares. */
  const servesStored = () =>
    getDb(ctx.db).execute(sql`DELETE FROM "DerivedDirtyTarget"`);
  const veto = (id: ExpenseId, value: string) =>
    getDb(ctx.db)
      .insert(decision)
      .values({
        channel: "veto",
        kind: "veto",
        subject: `expense:${id}`,
        slot: "spendingCategoryId",
        field: "spendingCategoryId",
        value,
        actorKind: "member",
        actorId: ctx.actor.userId,
      });
  const allocations = async (id: ExpenseId) =>
    ((await loadExpenseSpendingAllocations(ctx.db, [id])).get(id) ?? [])
      .map((row) => ({
        category: row.spendingCategoryId,
        amount: row.amount,
        incomplete: row.incomplete,
        suggested: row.suggested ?? false,
      }))
      .sort((a, b) => (b.amount ?? 0) - (a.amount ?? 0));

  it("applies only when every other source is empty, and each of them beats it", async () => {
    const f = await fixture();
    const none = { category: null, suggested: false };
    const guessed = { category: f.guess.id, suggested: true };
    const decided = { category: f.real.id, suggested: false };
    const db = getDb(ctx.db);
    const setExpense = (spendingCategoryId: SpendingCategoryId | null) =>
      updatePurchaseEventRecords(
        ctx.db,
        "expense",
        [{ id: f.expense.id, values: { spendingCategoryId } }],
        ctx.actor,
      );
    const setPurchase = (spendingCategoryId: SpendingCategoryId | null) =>
      updatePurchaseEventRecords(
        ctx.db,
        "purchase",
        [{ id: f.purchase.id, values: { spendingCategoryId } }],
        ctx.actor,
      );
    const setMapping = (values: Partial<typeof productCategory.$inferInsert>) =>
      db
        .update(productCategory)
        .set(values)
        .where(eq(productCategory.id, f.mapping.id));
    const setVendor = (values: Partial<typeof vendorTable.$inferInsert>) =>
      db.update(vendorTable).set(values).where(eq(vendorTable.id, f.vendor.id));

    expect(await effective(f.expense.id)).toEqual(none);
    await suggest(f.expense.id, f.real.id, { at: new Date("2026-09-01") });
    await suggest(f.expense.id, f.guess.id, {
      at: new Date("2026-09-02"),
      outcome: "guess",
    });
    // Another feature's newer answer is not a suggestion for this field.
    await suggest(f.expense.id, f.real.id, {
      at: new Date("2026-09-03"),
      feature: "benchmark:field-suggestion",
    });
    expect(await effective(f.expense.id)).toEqual(guessed);

    // merchant
    await setVendor({
      spendingProfile: vendorSpendingProfile.enum.single_category,
      defaultSpendingCategoryId: f.real.id,
    });
    expect(await effective(f.expense.id)).toEqual(decided);
    // context: a restaurant's food outranks the mapping
    await setMapping({ parentId: taxonomyId("food") });
    await setVendor({
      spendingProfile: vendorSpendingProfile.enum.restaurant,
    });
    expect(await effective(f.expense.id)).toEqual(decided);
    await setMapping({ parentId: null });
    await setVendor({
      spendingProfile: vendorSpendingProfile.enum.unspecified,
      defaultSpendingCategoryId: null,
    });
    expect(await effective(f.expense.id)).toEqual(guessed);
    // purchase
    await setPurchase(f.real.id);
    expect(await effective(f.expense.id)).toEqual(decided);
    await setPurchase(null);
    expect(await effective(f.expense.id)).toEqual(guessed);
    // mapping
    await setMapping({
      spendingCategoryMode: spendingCategoryMappingMode.enum.mapped,
      spendingCategoryId: f.real.id,
    });
    expect(await effective(f.expense.id)).toEqual(decided);
    // blocked is a decision that no default applies
    await setMapping({
      spendingCategoryMode: spendingCategoryMappingMode.enum.blocked,
      spendingCategoryId: null,
    });
    expect(await effective(f.expense.id)).toEqual(none);
    // override, even over a block
    await setExpense(f.real.id);
    expect(await effective(f.expense.id)).toEqual(decided);
    await setExpense(null);
    await setMapping({
      spendingCategoryMode: spendingCategoryMappingMode.enum.inherit,
    });
    expect(await effective(f.expense.id)).toEqual(guessed);
  });

  it("ignores lines, answers and categories that cannot carry a suggestion", async () => {
    const f = await fixture();
    const db = getDb(ctx.db);
    const none = { category: null, suggested: false };
    const unclassified = await f.line("unknown role", 5, {
      lineKind: "unclassified",
      trade: null,
    });
    const tax = await f.line("tax", 5, { lineKind: "tax" });
    const malformed = await f.line("malformed", 5);
    const vetoed = await f.line("vetoed", 5);
    for (const line of [unclassified, tax, vetoed])
      await suggest(line.id, f.guess.id);
    await suggest(malformed.id, "not a category");
    await veto(vetoed.id, f.guess.id);
    for (const line of [unclassified, tax, malformed, vetoed])
      expect(await effective(line.id)).toEqual(none);

    await suggest(f.expense.id, f.guess.id);
    await refreshExpenseShares(ctx.db, [f.expense.id]);
    await db.execute(sql`DELETE FROM "DerivedDirtyTarget"`);
    // A merged category's suggestion follows it to the keeper.
    await executeEntity(context(), {
      action: "merge",
      entity: "spendingCategory",
      data: { keepId: f.real.shortcode, mergeIds: [f.guess.shortcode] },
    });
    expect(await effective(f.expense.id)).toEqual({
      category: f.real.id,
      suggested: true,
    });
    await db
      .update(spendingCategory)
      .set({ deletedAt: new Date() })
      .where(eq(spendingCategory.id, f.real.id));
    expect(await effective(f.expense.id)).toEqual(none);
  });

  it("keeps an accepted suggestion as a decision, never a redundant override", async () => {
    const f = await fixture();
    await suggest(f.expense.id, f.guess.id);
    const explain = () =>
      explainField(context(), {
        entityKind: "expense",
        entityId: parseShortcodeFor("expense", f.expense.shortcode),
        field: "spendingCategoryId",
        surface: "list",
      });
    const guessed = await explain();
    expect(guessed.envelope).toMatchObject({
      result: {
        decision: {
          outcome: { kind: "value", value: f.guess.shortcode },
          provenance: { kind: "default", source: null },
        },
      },
    });
    expect(JSON.stringify(guessed)).toContain("AI suggestion");

    await updatePurchaseEventRecords(
      ctx.db,
      "expense",
      [{ id: f.expense.id, values: { spendingCategoryId: f.guess.id } }],
      ctx.actor,
    );
    const rows = await unwrapDb(ctx.db).execute(
      sql`SELECT ${expenseSpendingCategoryResolutionSql("e")} AS resolution FROM "Expense" e WHERE e.id=${f.expense.id}`,
      "objects",
    );
    expect(rows[0]?.resolution).toMatchObject({
      mode: "explicit",
      value: f.guess.shortcode,
      fallbackValue: null,
      matchesFallback: false,
    });
    expect(await readDecisionRedundancy(ctx.db)).toMatchObject({
      "expense.spendingCategoryId": 0,
    });
    // A reset removes the confirmation, and the preview says what is left.
    const accepted = await explain();
    expect(accepted.envelope).toMatchObject({
      result: {
        decision: {
          outcome: { kind: "value", value: f.guess.shortcode },
          provenance: { kind: "own" },
        },
      },
      current: {
        controls: {
          reset: {
            preview: {
              result: {
                decision: {
                  outcome: { kind: "value", value: f.guess.shortcode },
                  provenance: { kind: "default", source: null },
                },
              },
            },
          },
        },
      },
    });
    const labels = entityFieldModels.expense.fields.find(
      ({ key }) => key === "spendingCategoryId",
    )?.resolution?.labels;
    const acceptedEnvelope = fieldEnvelope(z.unknown(), z.unknown()).parse(
      accepted.envelope,
    );
    expect(fieldMatchesReset(acceptedEnvelope, labels)).toBe(false);
    // The same match against an unlabelled default would be redundant.
    expect(fieldMatchesReset(acceptedEnvelope, null)).toBe(true);

    await updatePurchaseEventRecords(
      ctx.db,
      "expense",
      [{ id: f.expense.id, values: { spendingCategoryId: null } }],
      ctx.actor,
    );
    expect(await effective(f.expense.id)).toEqual({
      category: f.guess.id,
      suggested: true,
    });
  });

  it("counts a guess from ten percent up, a pick always, and only the latest answer", async () => {
    const f = await fixture();
    const none = { category: null, suggested: false };
    const guessed = { category: f.guess.id, suggested: true };
    const cases = [
      { outcome: "guess", confidence: 0.09, expected: none },
      { outcome: "guess", confidence: 0.1, expected: guessed },
      { outcome: "guess", confidence: null, expected: none },
      { outcome: "pick", confidence: null, expected: guessed },
      { outcome: "pick", confidence: 0.05, expected: guessed },
    ];
    const lines = [];
    for (const [index, { expected, ...answered }] of cases.entries()) {
      const line = await f.line(`case ${index}`, 5);
      await suggest(line.id, f.guess.id, answered);
      expect(await effective(line.id)).toEqual(expected);
      lines.push(line);
    }
    // A weak latest answer never falls back to the strong one before it.
    await suggest(f.expense.id, f.guess.id, { at: new Date("2026-09-01") });
    expect(await effective(f.expense.id)).toEqual(guessed);
    await suggest(f.expense.id, f.real.id, {
      at: new Date("2026-09-02"),
      outcome: "guess",
      confidence: 0.09,
    });
    expect(await effective(f.expense.id)).toEqual(none);

    // The after-deploy step applies the same rule.
    await refreshExpenseShares(ctx.db, [f.expense.id]);
    const db = getDb(ctx.db);
    await db.execute(sql`UPDATE "ExpenseShare" SET "spendingCategoryId"=NULL`);
    await db.execute(sql`DELETE FROM "DerivedDirtyTarget"`);
    await refreshSuggestedCategoryShares(db);
    expect((await queued()).sort()).toEqual(
      lines
        .filter((_, index) => cases[index]!.expected === guessed)
        .map(({ id }) => id)
        .sort(),
    );
  });

  it("reads a malformed latest answer as none, never the valid one before it", async () => {
    const f = await fixture();
    const base = proposal(f.guess.id, "guess", 0.4);
    const withConfidence = (confidence: string | number | boolean) => ({
      ...base,
      proposal: { ...base.proposal, confidence },
    });
    const malformed = [
      { proposal: base.proposal },
      { ...base, outcome: null },
      { ...base, outcome: "none" },
      { ...base, outcome: "synthetic" },
      withConfidence("0.9"),
      withConfidence("NaN"),
      withConfidence(1.5),
      withConfidence(true),
    ];
    for (const [index, output] of malformed.entries()) {
      const line = await f.line(`malformed ${index}`, 5);
      await suggest(line.id, f.real.id, { at: new Date("2026-09-01") });
      expect((await effective(line.id)).category).toBe(f.real.id);
      await suggest(line.id, f.guess.id, {
        at: new Date("2026-09-02"),
        output,
      });
      expect(await effective(line.id)).toEqual({
        category: null,
        suggested: false,
      });
    }
    await suggest(f.expense.id, f.guess.id, {
      outcome: "guess",
      confidence: 1,
    });
    expect((await effective(f.expense.id)).category).toBe(f.guess.id);
  });

  it("keeps a weak guess in the inspector as a prediction, and drops the baseline when it supersedes one", async () => {
    const f = await fixture();
    await suggest(f.expense.id, f.guess.id, { at: new Date("2026-09-01") });
    await refreshExpenseShares(ctx.db, [f.expense.id]);
    await servesStored();
    await runFieldFillJob(
      ctx.db,
      {
        entity: "expense",
        recordId: f.expense.id,
        fields: ["spendingCategoryId"],
      },
      { produce: async () => proposal(f.real.id, "guess", 0.05) },
    );
    await settle();
    expect(await shares(f.expense.id)).toEqual([
      { category: null, incomplete: true },
    ]);
    const origin = await describeFieldOrigin(
      ctx.db,
      "expense",
      f.expense.id,
      "spendingCategoryId",
    );
    expect(origin?.guess).toMatchObject({
      value: f.real.shortcode,
      confidence: 0.05,
    });
  });

  it("honours a veto across a category merge, in both directions", async () => {
    const f = await fixture();
    const none = { category: null, suggested: false };
    const intoVetoed = await f.line("suggested into vetoed", 5);
    await suggest(intoVetoed.id, f.guess.id);
    await veto(intoVetoed.id, f.real.id);
    const vetoedAway = await f.line("vetoed into suggested", 5);
    await suggest(vetoedAway.id, f.real.id);
    await veto(vetoedAway.id, f.guess.id);
    expect((await effective(intoVetoed.id)).category).toBe(f.guess.id);
    expect((await effective(vetoedAway.id)).category).toBe(f.real.id);

    // A previewed merge reads the same way as the merge itself.
    const drafted = await unwrapDb(ctx.db).execute(
      sql`SELECT bulk."spendingCategoryId" AS category
        FROM (${effectiveExpenseSpendingCategoriesSql(sql`"Expense"`, {
          categoryRedirects: [{ id: f.guess.id, keepId: f.real.id }],
        })}) bulk WHERE bulk."expenseId" IN (${intoVetoed.id}, ${vetoedAway.id})`,
      "objects",
    );
    expect(drafted).toEqual([{ category: null }, { category: null }]);
    await executeEntity(context(), {
      action: "merge",
      entity: "spendingCategory",
      data: { keepId: f.real.shortcode, mergeIds: [f.guess.shortcode] },
    });
    expect(await effective(intoVetoed.id)).toEqual(none);
    expect(await effective(vetoedAway.id)).toEqual(none);
  });

  it("keeps a rejected category out of the field ledger after its merge", async () => {
    const f = await fixture();
    const vetoed = await f.line("ledger vetoed", 5);
    await veto(vetoed.id, f.guess.id);
    await executeEntity(context(), {
      action: "merge",
      entity: "spendingCategory",
      data: { keepId: f.real.shortcode, mergeIds: [f.guess.shortcode] },
    });
    // The next answer names the keeper, which now stands for the rejected one.
    const predicted = async (id: ExpenseId) => {
      await runFieldFillJob(
        ctx.db,
        { entity: "expense", recordId: id, fields: ["spendingCategoryId"] },
        { produce: async () => proposal(f.real.id, "guess", 0.05) },
      );
      const origin = await describeFieldOrigin(
        ctx.db,
        "expense",
        id,
        "spendingCategoryId",
      );
      return origin?.guess?.value ?? null;
    };
    expect(await predicted(vetoed.id)).toBeNull();
    expect(await predicted(f.expense.id)).toBe(f.real.shortcode);
  });

  it("previews a merge that takes away a suggestion, whichever side names it", async () => {
    const f = await fixture();
    const intoKeeper = await f.line("suggested into the keeper", 10);
    await suggest(intoKeeper.id, f.real.id);
    await veto(intoKeeper.id, f.guess.id);
    const request = {
      action: "spendingCategoryMerge" as const,
      keepId: parseShortcodeFor("spendingCategory", f.real.shortcode),
      mergeIds: [parseShortcodeFor("spendingCategory", f.guess.shortcode)],
    };
    const stale = await previewSpendingClassificationReview(ctx.db, request);
    expect(stale.changedExpenseCount).toBe(1);
    expect(stale.records).toEqual([
      expect.objectContaining({
        expenseId: intoKeeper.shortcode,
        outcome: "changed",
        before: [`${f.real.name} (Suggested)`],
        after: [null],
      }),
    ]);
    expect(stale.categoryDeltas).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          spendingCategoryId: f.real.shortcode,
          deltaCents: "-1000",
        }),
      ]),
    );

    // A later suggestion into either side makes the preview stale.
    const intoLoser = await f.line("suggested into the loser", 5);
    await suggest(intoLoser.id, f.guess.id);
    await veto(intoLoser.id, f.real.id);
    await expect(
      applySpendingClassificationReview(context(), {
        request,
        fingerprint: stale.fingerprint,
      }),
    ).rejects.toThrow(/fresh preview/iu);
    const preview = await previewSpendingClassificationReview(ctx.db, request);
    expect(preview.changedExpenseCount).toBe(2);

    await settle();
    await applySpendingClassificationReview(context(), {
      request,
      fingerprint: preview.fingerprint,
    });
    await settle();
    for (const { id } of [intoKeeper, intoLoser]) {
      expect((await effective(id)).category).toBeNull();
      expect(await shares(id)).toEqual([{ category: null, incomplete: true }]);
    }
  });

  it("keeps a refund open when a suggestion is what gives its order one category", async () => {
    const f = await fixture();
    const order = await createPurchaseEventRecord(ctx.db, "purchase", {
      date: "2026-09-01",
      vendorId: f.vendor.id,
    });
    const on = { purchaseId: order.id };
    await f.line("confirmed", 10, { ...on, spendingCategoryId: f.real.id });
    const free = await f.line("free", 0, on);
    const refund = await f.line("tax refund", -1, { ...on, lineKind: "tax" });
    const open = {
      category: null,
      amount: -1,
      incomplete: true,
      suggested: false,
    };
    expect(await allocations(refund.id)).toEqual([open]);
    await suggest(free.id, f.real.id);
    const suggested = { ...open, category: f.real.id, suggested: true };
    // Stored and live reads agree.
    await refreshExpenseShares(ctx.db, [refund.id]);
    expect(await allocations(refund.id)).toEqual([suggested]);
    await servesStored();
    expect(await allocations(refund.id)).toEqual([suggested]);

    await updatePurchaseEventRecords(
      ctx.db,
      "expense",
      [{ id: free.id, values: { spendingCategoryId: f.real.id } }],
      ctx.actor,
    );
    expect(await allocations(refund.id)).toEqual([
      { ...suggested, incomplete: false, suggested: false },
    ]);
  });

  it("marks only the shares that follow a suggested line", async () => {
    const f = await fixture();
    const order = async () => {
      const { id, shortcode } = await createPurchaseEventRecord(
        ctx.db,
        "purchase",
        { date: "2026-09-01", vendorId: f.vendor.id },
      );
      return { on: { purchaseId: id }, id, shortcode };
    };
    // Half of this tax follows a suggested line and half an unknown one.
    const split = await order();
    const guessedLine = await f.line("split guess", 10, split.on);
    await f.line("split unknown", 10, split.on);
    const splitTax = await f.line("split tax", 2, {
      ...split.on,
      lineKind: "tax",
    });
    await suggest(guessedLine.id, f.guess.id);
    // This fee follows the confirmed line, not the return suggested the same.
    const mixed = await order();
    await f.line("kept", 10, { ...mixed.on, spendingCategoryId: f.guess.id });
    const returned = await f.line("returned", -4, mixed.on);
    const fee = await f.line("fee", 1, { ...mixed.on, lineKind: "fee" });
    const back = await f.line("tax back", -1, { ...mixed.on, lineKind: "tax" });
    // An unknown line role keeps the whole order open without making the
    // confirmed line's share a suggestion.
    await f.line("unknown role", 1, {
      ...mixed.on,
      lineKind: "unclassified",
      trade: null,
    });
    await suggest(returned.id, f.guess.id);

    const check = async () => {
      const shares = await allocations(splitTax.id);
      expect(shares).toHaveLength(2);
      expect(shares).toEqual(
        expect.arrayContaining([
          {
            category: f.guess.id,
            amount: 1,
            incomplete: true,
            suggested: true,
          },
          { category: null, amount: 1, incomplete: true, suggested: false },
        ]),
      );
      expect(await allocations(fee.id)).toEqual([
        {
          category: f.guess.id,
          amount: 1,
          incomplete: true,
          suggested: false,
        },
      ]);
      expect(await allocations(back.id)).toEqual([
        { category: f.guess.id, amount: -1, incomplete: true, suggested: true },
      ]);
      const summary = (
        await loadPurchaseSpendingCategorySummaries(ctx.db, [split.id])
      ).get(split.id);
      expect(summary).toMatchObject({
        state: "partial",
        categories: [{ id: f.guess.shortcode, amount: 11, suggested: true }],
        categorizedLineCount: 0,
      });
      // A record read builds the same summary through its own query.
      const read = await executeEntity(context(), {
        action: "get",
        entity: "purchase",
        id: split.shortcode,
        missing: "error",
      });
      expect(read).toMatchObject({
        item: {
          fields: {
            spendingCategorySummary: {
              result: {
                decision: {
                  outcome: {
                    value: {
                      categories: [{ id: f.guess.shortcode, suggested: true }],
                    },
                  },
                },
              },
            },
          },
        },
      });
    };
    await check();
    await settle();
    await servesStored();
    await check();
  });

  it("never shows a suggestion to the model as a category", async () => {
    const f = await fixture();
    const sibling = await f.line("sibling", 20);
    const read = async () =>
      Promise.all(
        [f.expense, sibling].map(({ shortcode }) =>
          loadFinanceSuggestionContext(ctx.db, "expense", shortcode),
        ),
      );
    const before = await read();
    await suggest(f.expense.id, f.guess.id);
    await suggest(sibling.id, f.guess.id);
    await refreshExpenseShares(ctx.db, [f.expense.id]);
    expect(await effective(sibling.id)).toEqual({
      category: f.guess.id,
      suggested: true,
    });
    const after = await read();
    expect(after.map(({ subject }) => subject)).toEqual(
      before.map(({ subject }) => subject),
    );
    expect(after.map(({ fingerprint }) => fingerprint)).toEqual(
      before.map(({ fingerprint }) => fingerprint),
    );
  });

  it("refreshes stored shares when an answer is saved, and keeps them open for review", async () => {
    const f = await fixture();
    const tax = await f.line("tax", 6, { lineKind: "tax" });
    await settle();
    const open = [{ category: null, incomplete: true }];
    expect(await shares(f.expense.id)).toEqual(open);
    expect(await shares(tax.id)).toEqual(open);

    await runFieldFillJob(
      ctx.db,
      {
        entity: "expense",
        recordId: f.expense.id,
        fields: ["spendingCategoryId"],
      },
      { produce: async () => proposal(f.guess.id) },
    );
    await settle();
    const suggested = [{ category: f.guess.id, incomplete: true }];
    expect(await shares(f.expense.id)).toEqual(suggested);
    // Tax follows the lines it belongs to.
    expect(await shares(tax.id)).toEqual(suggested);

    await updatePurchaseEventRecords(
      ctx.db,
      "expense",
      [{ id: f.expense.id, values: { spendingCategoryId: f.guess.id } }],
      ctx.actor,
    );
    await settle();
    const decided = [{ category: f.guess.id, incomplete: false }];
    expect(await shares(f.expense.id)).toEqual(decided);
    expect(await shares(tax.id)).toEqual(decided);
  });

  it("lists a suggested line as categorized while its category gap stays open", async () => {
    const f = await fixture();
    const decided = await f.line("decided", 25, {
      spendingCategoryId: f.real.id,
    });
    const blank = await f.line("blank", 15);
    await suggest(f.expense.id, f.guess.id);
    await refreshExpenseShares(ctx.db, [f.expense.id]);
    await publishQualityFixtures(ctx.db, "expense");
    const listed = async (filters: ExpenseFilters) =>
      (
        await getDb(ctx.db)
          .select({ id: expenseTable.id })
          .from(expenseTable)
          .where(await expenseScaffold.prepareWhere(ctx.db, filters))
      )
        .map(({ id }) => id)
        .sort();
    expect(await listed({ spendingCategoryPresenceFilter: "none" })).toEqual([
      blank.id,
    ]);
    expect(await listed({ spendingCategoryPresenceFilter: "has" })).toEqual(
      [f.expense.id, decided.id].sort(),
    );
    expect(await listed({ dataGap: ["expense_spending_category"] })).toEqual(
      [f.expense.id, blank.id].sort(),
    );
    // The saved view for suggestions still to be reviewed.
    expect(
      await listed({
        spendingCategoryPresenceFilter: "has",
        dataGap: ["expense_spending_category"],
      }),
    ).toEqual([f.expense.id]);
  });

  it("resolves a batch with one indexed read of saved answers", async () => {
    const f = await fixture();
    const db = getDb(ctx.db);
    const lines = [f.expense.id];
    for (let index = 0; index < 11; index++)
      lines.push((await f.line(`batch ${index}`, 5)).id);
    for (const id of lines) await suggest(id, f.guess.id);
    // Answers about other records must cost the batch nothing.
    await db.execute(sql`
      INSERT INTO "Answer" ("inputHash", feature, producer, "promptVersion", output, field, "recordKey", "createdAt")
      SELECT 'synthetic:noise:' || n, 'field-suggestion', ${answerProducer.enum.model}, '1',
        jsonb_build_object('proposal', jsonb_build_object('value', ${f.guess.id}::text)),
        'spendingCategoryId', 'expense:' || gen_random_uuid(), now()
      FROM generate_series(1, 20000) n`);
    await db.execute(sql`ANALYZE "Answer"`);
    const result = await unwrapDb(ctx.db).execute(
      sql`EXPLAIN (ANALYZE, FORMAT JSON) ${effectiveExpenseSpendingCategoriesSql(sql`"Expense"`)}`,
      "objects",
    );
    const plan = z
      .array(z.object({ Plan: planNode }))
      .parse(result[0]?.["QUERY PLAN"])[0]!.Plan;
    const reads: z.infer<typeof planNode>[] = [];
    const inspect = (node: z.infer<typeof planNode>) => {
      if (node["Relation Name"] === "Answer") reads.push(node);
      node.Plans?.forEach(inspect);
    };
    inspect(plan);
    expect(reads).toHaveLength(1);
    expect(reads[0]?.["Index Name"]).toBe("Answer_recordKey_feature_field_idx");
    expect(reads[0]!["Actual Rows"] * reads[0]!["Actual Loops"]).toBe(
      lines.length,
    );
  });

  it("moves money out of Uncategorized without changing the total", async () => {
    const f = await fixture();
    await f.line("decided", 25, { spendingCategoryId: f.real.id });
    const blank = await f.line("blank", 15);
    await f.line("tax", 10, { lineKind: "tax" });
    await f.line("credit", -4);
    await settle();
    const report = async () => {
      const analysis = await expenseAnalyzeWorkflow(ctx.db, {
        filters: { search: "synthetic suggestion" },
        rowDimension: "spendingCategory",
        spendingCategoryRollup: "root",
        comparison: "none",
      });
      if (analysis.status !== "ready") throw new Error(analysis.status);
      const byRow = new Map(
        analysis.cells.map((cell) => [cell.rowKey, cell.current.net ?? 0]),
      );
      const sum = [...byRow.values()].reduce((total, net) => total + net, 0);
      expect(sum).toBeCloseTo(106, 6);
      expect(analysis.totals.scope.current.net).toBeCloseTo(106, 6);
      return (code: string) => byRow.get(code) ?? 0;
    };
    // Tax of 10 follows the positive lines by cost: 6, 2.5 and 1.5.
    const before = await report();
    expect(before(f.guess.shortcode)).toBe(0);
    expect(before(f.real.shortcode)).toBeCloseTo(27.5, 6);
    expect(before("uncategorized")).toBeCloseTo(78.5, 6);
    await suggest(f.expense.id, f.guess.id);
    // The after-deploy step is what makes answers saved earlier take effect.
    await refreshSuggestedCategoryShares(getDb(ctx.db));
    await settle();
    const after = await report();
    expect(after(f.guess.shortcode)).toBeCloseTo(66, 6);
    expect(after(f.real.shortcode)).toBeCloseTo(27.5, 6);
    expect(after("uncategorized")).toBeCloseTo(12.5, 6);
    expect(await shares(blank.id)).toEqual([
      { category: null, incomplete: true },
    ]);
  });

  it("says how much of every category total is only suggested", async () => {
    const f = await fixture();
    await f.line("decided", 40, { spendingCategoryId: f.guess.id });
    const tax = await f.line("tax", 10, { lineKind: "tax" });
    await suggest(f.expense.id, f.guess.id);
    // Tax follows the lines by cost, so 66 of the category's 110 is suggested.
    const analyze = async (
      rowDimension: "spendingCategory" | "trade",
      columnDimension?: "spendingCategory",
    ) => {
      const analysis = await expenseAnalyzeWorkflow(ctx.db, {
        filters: { search: "synthetic suggestion" },
        rowDimension,
        columnDimension,
        spendingCategoryRollup: "root",
        comparison: "none",
      });
      if (analysis.status !== "ready") throw new Error(analysis.status);
      return analysis;
    };
    const plot = async (groupBy: "spendingCategory" | "vendor") =>
      (
        await executePlotQuery(
          {
            db: ctx.db,
            actorContext: ctx.actor,
          } as AuthenticatedOperationContext,
          {
            dateFrom: "2026-09-01",
            dateTo: "2026-09-30",
            granularity: "month",
            compare: "none",
            series: [{ metric: "expense.spending_net", groupBy }],
          },
          { loadCoachingOverview: vi.fn() },
        )
      ).series;
    const cashFlow = async (irregular: "grouped" | "separate") =>
      (
        await cashFlowProjection(
          ctx.db,
          cashFlowProjectionInput.parse({ irregular }),
          "2026-10-15",
        )
      ).baseline;

    const check = async () => {
      const byCategory = await analyze("spendingCategory");
      expect(byCategory.cells).toEqual([
        expect.objectContaining({
          rowKey: f.guess.shortcode,
          current: expect.objectContaining({ net: 110, suggestedNet: 66 }),
        }),
      ]);
      expect(byCategory.totals.grid.current.suggestedNet).toBe(66);
      const matrix = await analyze("trade", "spendingCategory");
      expect(
        matrix.cells.reduce(
          (sum, cell) => sum + (cell.current.suggestedNet ?? 0),
          0,
        ),
      ).toBe(66);
      // A total that makes no category claim carries nothing to label.
      expect(JSON.stringify(await analyze("trade"))).not.toContain("suggested");

      const sankey = await expenseFlowSankey(ctx.db, {
        search: "synthetic suggestion",
      });
      expect(
        sankey.nodes.flatMap(({ id, suggestedNet }) =>
          suggestedNet === undefined ? [] : [{ id, suggestedNet }],
        ),
      ).toEqual([
        { id: `spendingCategory:${f.guess.shortcode}`, suggestedNet: 66 },
      ]);

      expect(
        (await plot("spendingCategory")).find(
          ({ breakdownKey }) => breakdownKey === f.guess.shortcode,
        ),
      ).toMatchObject({ total: 11000, meta: { suggestedCents: 6600 } });
      expect(JSON.stringify(await plot("vendor"))).not.toContain("suggested");

      // The category's own page discloses the same part beside its total.
      const months = await getMonthlyExpenseSpend(
        ctx.db,
        {
          source: {
            entityKind: "spendingCategory",
            entityId: f.guess.shortcode,
          },
        },
        "2026-10-15",
      );
      expect(months).toHaveLength(12);
      expect(months.filter(({ cents }) => cents !== 0)).toEqual([
        { month: "2026-09", cents: 11000, suggestedCents: 6600 },
      ]);
      expect(months[0]).toEqual({ month: "2025-11", cents: 0 });

      for (const mode of ["grouped", "separate"] as const)
        expect(await cashFlow(mode)).toEqual([
          expect.objectContaining({
            trailingTotal: 110,
            suggestedTrailingTotal: 66,
          }),
        ]);

      const { items } = await getCalendarRange(ctx.db, {
        startDate: "2026-09-01",
        endDateExclusive: "2026-10-01",
      });
      const shown = items.flatMap((item) =>
        item.kind === "purchase" || item.kind === "expense"
          ? (item.spendingContext?.spendingCategories ?? [])
          : [],
      );
      expect(shown).toEqual([
        expect.objectContaining({
          id: f.guess.shortcode,
          amount: 110,
          suggested: true,
        }),
      ]);
    };
    await check();
    await settle();
    await servesStored();
    await check();

    // Next month's comparison says its earlier period rests on a guess.
    const nextMonth = { dateFrom: "2026-10-01", dateTo: "2026-10-30" };
    const compared = await expenseAnalyzeWorkflow(ctx.db, {
      filters: { search: "synthetic suggestion", ...nextMonth },
      rowDimension: "spendingCategory",
      spendingCategoryRollup: "root",
      comparison: "previousPeriod",
    });
    if (compared.status !== "ready") throw new Error(compared.status);
    expect(compared.cells).toEqual([
      expect.objectContaining({
        current: expect.not.objectContaining({
          suggestedNet: expect.anything(),
        }),
        previous: expect.objectContaining({ net: 110, suggestedNet: 66 }),
      }),
    ]);
    const { series } = await executePlotQuery(
      { db: ctx.db, actorContext: ctx.actor } as AuthenticatedOperationContext,
      {
        ...nextMonth,
        granularity: "month",
        compare: "previous_period",
        series: [
          { metric: "expense.spending_net", groupBy: "spendingCategory" },
        ],
      },
      { loadCoachingOverview: vi.fn() },
    );
    expect(
      series.map(({ role, total, compareTotal, meta }) => ({
        role,
        total,
        compareTotal,
        flagged: meta?.compareSuggested,
        suggestedCents: meta?.suggestedCents,
      })),
    ).toEqual(
      ["other", "rollup"].map((role) => ({
        role,
        total: 0,
        compareTotal: 11000,
        flagged: true,
        suggestedCents: undefined,
      })),
    );

    // The tax line's own explanation marks the share it takes from the guess.
    const explained = await explainField(context(), {
      entityKind: "expense",
      entityId: parseShortcodeFor("expense", tax.shortcode),
      field: "spendingCategoryId",
      surface: "list",
    });
    expect(explained.sources).toEqual([
      expect.objectContaining({
        value: expect.objectContaining({ amount: 10, suggested: true }),
      }),
    ]);
    const evidence = JSON.stringify(explained.resolutionEvidence);
    expect(evidence).toContain("$6 share · $60 item cost · Suggested");
    expect(evidence).toContain('$4 share · $40 item cost"');

    // Confirming the line leaves nothing to label.
    await updatePurchaseEventRecords(
      ctx.db,
      "expense",
      [{ id: f.expense.id, values: { spendingCategoryId: f.guess.id } }],
      ctx.actor,
    );
    expect(JSON.stringify(await analyze("spendingCategory"))).not.toContain(
      "suggested",
    );
    expect(JSON.stringify(await plot("spendingCategory"))).not.toContain(
      "suggested",
    );
  });

  it("marks a suggested category in a bank transaction's summary", async () => {
    const f = await fixture();
    await f.line("decided", 25, { spendingCategoryId: f.real.id });
    await suggest(f.expense.id, f.guess.id);
    const account = await createRepoEntity(ctx, "financialAccount", {
      name: "Synthetic suggestion cash",
      identity: { kind: "cash" },
    });
    const { entityId } = await createRepoEntity(ctx, "financialTransaction", {
      accountId: account.output.id,
      kind: "purchase",
      status: "posted",
      amount: 85,
      postedDate: "2026-09-02",
      allocations: [{ purchaseId: f.purchase.shortcode, amount: 85 }],
    });
    const summary = (
      await loadTransactionSpendingCategorySummaries(ctx.db, [entityId])
    ).get(entityId);
    expect(
      new Map(summary?.categories.map(({ id, suggested }) => [id, suggested])),
    ).toEqual(
      new Map([
        [f.guess.shortcode, true],
        [f.real.shortcode, undefined],
      ]),
    );
  });

  it("requests only shares a saved suggestion can fill, and settles after one refresh", async () => {
    const f = await fixture();
    await f.line("no answer", 5);
    const removed = await category("removed");
    const gone = await f.line("deleted category", 5);
    await suggest(f.expense.id, f.guess.id);
    await suggest(gone.id, removed.id);
    const db = getDb(ctx.db);
    await db
      .update(spendingCategory)
      .set({ deletedAt: new Date() })
      .where(eq(spendingCategory.id, removed.id));
    // None of these can take a suggestion, on this deploy or the next.
    const vetoed = await f.line("vetoed", 5);
    await suggest(vetoed.id, f.guess.id);
    await veto(vetoed.id, f.guess.id);
    const weak = await f.line("weak", 5);
    await suggest(weak.id, f.guess.id, { outcome: "guess", confidence: 0.02 });
    const group = await category("group");
    const grouped = await f.line("group only", 5);
    await suggest(grouped.id, group.id);
    await executeEntity(context(), {
      action: "update",
      entity: "spendingCategory",
      id: group.shortcode,
      data: { groupOnly: true },
    });
    const parent = await insertFieldsFixture(ctx.db, "productCategory", {
      name: "Synthetic blocked goods",
      spendingCategoryMode: spendingCategoryMappingMode.enum.blocked,
    });
    const child = await insertFieldsFixture(ctx.db, "productCategory", {
      name: "Synthetic blocked kind",
      parentId: parent.id,
    });
    const blockedProduct = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic blocked item",
      categoryId: child.id,
    });
    const blocked = await f.line("blocked", 5, {
      productId: blockedProduct.id,
    });
    await suggest(blocked.id, f.guess.id);
    for (const line of [vetoed, weak, grouped, blocked, gone])
      expect(await effective(line.id)).toEqual({
        category: null,
        suggested: false,
      });
    await refreshExpenseShares(ctx.db, [f.expense.id]);
    // The stored rows as the previous release left them.
    await db.execute(
      sql`UPDATE "ExpenseShare" SET "spendingCategoryId"=NULL,"categoryIncomplete"=true`,
    );
    await db.execute(sql`DELETE FROM "DerivedDirtyTarget"`);
    await refreshSuggestedCategoryShares(db);
    expect(await queued()).toEqual([f.expense.id]);
    await settle();
    expect(await shares(f.expense.id)).toEqual([
      { category: f.guess.id, incomplete: true },
    ]);
    await refreshSuggestedCategoryShares(db);
    expect(await queued()).toEqual([]);
  });
});
