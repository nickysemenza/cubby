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
import { taxonomyId } from "tooling/test/product-category-fixtures";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";
import { z } from "zod";

import { expenseAnalyzeWorkflow } from "~/domains/expense/server/operations/expense.server";
import { loadFinanceSuggestionContext } from "~/domains/financial-transaction/server/repo/finance-suggestion-context";
import {
  createPurchaseEventRecord,
  updatePurchaseEventRecords,
} from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { runFieldFillJob } from "~/server/ai/fields/fill-job";
import { readDecisionRedundancy } from "~/server/ai/fields/repo/decision-redundancy";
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
import { explainField } from "~/server/generic/field-explanation/operations/field-explanation.server";
import { drainFixtureDerivedWrites } from "~/server/testing/derived-refresh";
import { publishQualityFixtures } from "~/server/testing/quality.fixtures";
import { createTestRequestContext } from "~/server/testing/request-context";

import {
  effectiveExpenseSpendingCategoriesSql,
  effectiveExpenseSpendingCategorySql,
  expenseSpendingCategoryResolutionSql,
} from "./expense-category-resolution";
import { refreshExpenseShares } from "./expense-share-store";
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
  const proposal = (value: string, outcome = "pick") => ({
    proposal: { value, label: null, confidence: 0.4, runnerUp: null },
    outcome,
  });
  const category = (name: string) =>
    insertFieldsFixture(ctx.db, "spendingCategory", {
      name: `Synthetic ${name}`,
    });

  async function suggest(
    id: ExpenseId,
    value: string,
    options: { at?: Date; feature?: string; outcome?: string } = {},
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
        output: proposal(value, options.outcome),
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
    await db.insert(decision).values({
      channel: "veto",
      kind: "veto",
      subject: `expense:${vetoed.id}`,
      slot: "spendingCategoryId",
      field: "spendingCategoryId",
      value: f.guess.id,
      actorKind: "member",
      actorId: ctx.actor.userId,
    });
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
    // The reset preview must not offer the suggestion as an equal fallback.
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
            preview: { result: { decision: { outcome: { kind: "empty" } } } },
          },
        },
      },
    });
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
    await refreshExpenseShares(ctx.db, [f.expense.id]);
    // The stored rows as the previous release left them.
    await db.execute(
      sql`UPDATE "ExpenseShare" SET "spendingCategoryId"=NULL,"categoryIncomplete"=true`,
    );
    await db.execute(sql`DELETE FROM "DerivedDirtyTarget"`);
    const queued = async () =>
      (
        await db.execute<{ id: string }>(
          sql`SELECT "entityId"::text AS id FROM "DerivedDirtyTarget" WHERE compute='table:Expense'`,
        )
      ).rows.map(({ id }) => id);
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
