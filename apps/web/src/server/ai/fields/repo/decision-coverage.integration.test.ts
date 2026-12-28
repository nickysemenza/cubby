import { suggestionAnswer } from "@cubby/schemas/ai-evaluation";
import { entitySchema } from "@cubby/schemas/entity";
import { suggestFieldKeys } from "@cubby/schemas/entity-fields";
import { costTypeSchema } from "@cubby/schemas/expense-fields";
import { expenseLineKindSchema } from "@cubby/schemas/expense-line-kind";
import {
  answerProducer,
  decisionActorKind,
  decisionChannel,
  decisionKind,
} from "@cubby/schemas/field-provenance";
import type { ParseableSchema } from "@cubby/schemas/parseable-schema";
import { tradeSchema } from "@cubby/schemas/task-fields";
import { eq, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";
import { z } from "zod";

import {
  HISTORY_CATEGORY_SUGGESTION_FEATURE,
  HISTORY_CATEGORY_SUGGESTION_PROMPT_VERSION,
} from "~/domains/expense/server/repo/expense-category-suggestion-sql";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { FIELD_SUGGESTION_FEATURE } from "~/server/ai/policy/features";
import { entityIdentity } from "~/server/db/entity-identity-schema";
import { getDb, unwrapDb } from "~/server/db/helpers/core";
import { expense, product, spendingCategory } from "~/server/db/schema";
import { answer, decision } from "~/server/db/tables/field-provenance";

import { appendDecisions } from "./append-decisions";
import {
  expenseCategorySuggestionAccuracySql,
  readDecisionCoverage,
} from "./decision-coverage";
import { FIELD_RESEARCH_FEATURE } from "./field-answer";
import { recordScopeKey } from "./provenance-keys";

describe("readDecisionCoverage", () => {
  const ctx = withTestDb();
  const minute = 60_000;

  const seedProduct = (name: string) =>
    insertFieldsFixture(ctx.db, "product", { name });

  async function seedAnswer(
    subject: string,
    field: string,
    value: string | string[] | null,
    options: Partial<typeof answer.$inferInsert> = {},
  ) {
    const inputHash = crypto.randomUUID();
    await getDb(ctx.db)
      .insert(answer)
      .values({
        inputHash,
        feature: FIELD_SUGGESTION_FEATURE.feature,
        producer: "model",
        promptVersion: FIELD_SUGGESTION_FEATURE.promptVersion,
        output: {
          proposal:
            value === null
              ? null
              : { value, label: null, confidence: 0.9, runnerUp: null },
          outcome: value === null ? "none" : "pick",
        },
        field,
        recordKey: subject,
        ...options,
      });
    return inputHash;
  }

  async function coverage(key: string) {
    const row = (await readDecisionCoverage(ctx.db)).find(
      (candidate) => candidate.key === key,
    );
    if (!row) throw new Error(`No coverage for ${key}`);
    return row;
  }

  async function deleteProduct(id: typeof product.$inferSelect.id) {
    const deletedAt = new Date();
    const db = getDb(ctx.db);
    await db.update(product).set({ deletedAt }).where(eq(product.id, id));
    await db
      .update(entityIdentity)
      .set({ deletedAt })
      .where(eq(entityIdentity.id, id));
  }

  it("covers every catalog field in order, with no answers saved", async () => {
    await seedProduct("Synthetic lamp");
    const rows = await readDecisionCoverage(ctx.db);
    expect(rows.map((row) => row.key)).toEqual([...suggestFieldKeys]);
    expect(await coverage("product.brandId")).toEqual({
      key: "product.brandId",
      total: 1,
      suggested: 0,
      accepted: null,
      redundant: null,
      stale: 0,
      tbd: 1,
      abstained: 0,
      accuracy: null,
    });
    expect((await coverage("expense.spendingCategoryId")).accuracy).toEqual({
      ai: { reviewed: 0, kept: 0 },
      history: { reviewed: 0, kept: 0 },
    });
  });

  it("counts only the newest answer of each live record", async () => {
    const names = ["replaced", "outdated", "blank", "unasked", "deleted"];
    const [replaced, outdated, blank, unasked, deleted] = await Promise.all(
      names.map(async (name) => {
        const row = await seedProduct(`Synthetic ${name}`);
        return { id: row.id, subject: recordScopeKey("product", row.id) };
      }),
    );
    if (!replaced || !outdated || !blank || !unasked || !deleted)
      throw new Error("Missing synthetic products");
    const field = "categoryId";
    const older = new Date(Date.now() - minute);
    const picked = crypto.randomUUID();

    // An outdated abstention gave way to a current pick.
    await seedAnswer(replaced.subject, field, null, {
      promptVersion: "2025-01-01.0",
      createdAt: older,
    });
    await seedAnswer(replaced.subject, field, picked);
    // A current pick gave way to an abstention from another version.
    await seedAnswer(outdated.subject, field, picked, { createdAt: older });
    await seedAnswer(outdated.subject, field, null, {
      promptVersion: "2025-01-01.0",
    });
    await seedAnswer(blank.subject, field, " ");
    // Research and benchmarks are not this decision's saved answers.
    await seedAnswer(unasked.subject, field, picked, {
      feature: FIELD_RESEARCH_FEATURE,
    });
    await seedAnswer(unasked.subject, field, picked, {
      feature: "benchmark:field-suggestion",
    });
    await seedAnswer(deleted.subject, field, picked);
    await deleteProduct(deleted.id);

    expect(await coverage("product.categoryId")).toEqual({
      key: "product.categoryId",
      total: 4,
      suggested: 1,
      accepted: null,
      redundant: null,
      stale: 1,
      tbd: 1,
      abstained: 2,
      accuracy: null,
    });
    expect(await coverage("product.brandId")).toMatchObject({
      suggested: 0,
      tbd: 4,
    });
  });

  it("reads an undecided placeholder as an abstention", async () => {
    const vendor = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic vendor",
    });
    await seedAnswer(
      recordScopeKey("vendor", vendor.id),
      "spendingProfile",
      "unspecified",
    );
    expect(await coverage("vendor.spendingProfile")).toMatchObject({
      suggested: 0,
      abstained: 1,
    });
  });

  it("counts acceptance only while a decision in force names the answer", async () => {
    const field = "categoryId";
    const value = crypto.randomUUID();
    const seed = async (name: string) => {
      const row = await seedProduct(name);
      const subject = recordScopeKey("product", row.id);
      return {
        id: row.id,
        subject,
        hash: await seedAnswer(subject, field, value),
      };
    };
    const linked = await seed("Synthetic linked");
    const matching = await seed("Synthetic matching");
    const deleted = await seed("Synthetic deleted");
    const accept = (subject: string, proposalHash: string | null) =>
      appendDecisions(ctx.db, ctx.actor, [
        {
          channel: "assignment",
          kind: "set",
          subject,
          field,
          value,
          proposalHash,
        },
      ]);

    // The same value without a link, or with another record's, proves nothing.
    await accept(matching.subject, null);
    expect((await coverage("product.categoryId")).accepted).toBeNull();
    await accept(matching.subject, linked.hash);
    expect((await coverage("product.categoryId")).accepted).toBeNull();

    await accept(linked.subject, linked.hash);
    await accept(deleted.subject, deleted.hash);
    expect((await coverage("product.categoryId")).accepted).toBe(2);
    await deleteProduct(deleted.id);
    expect((await coverage("product.categoryId")).accepted).toBe(1);

    // Asking again keeps the acceptance; a later edit replaces it.
    await seedAnswer(linked.subject, field, null);
    expect((await coverage("product.categoryId")).accepted).toBe(1);
    await accept(linked.subject, null);
    expect((await coverage("product.categoryId")).accepted).toBeNull();
  });

  it("counts a best-guess answer as suggested, not abstained or accepted", async () => {
    const vendor = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic corner market",
    });
    const guessedCategoryId = crypto.randomUUID();
    await seedAnswer(
      recordScopeKey("vendor", vendor.id),
      "defaultSpendingCategoryId",
      guessedCategoryId,
      {
        output: {
          proposal: {
            value: guessedCategoryId,
            label: "Groceries",
            confidence: 0.25,
            runnerUp: null,
          },
          outcome: "guess",
        },
      },
    );
    expect(await coverage("vendor.defaultSpendingCategoryId")).toMatchObject({
      suggested: 1,
      accepted: null,
      abstained: 0,
    });
  });

  it("measures per-source spending-category suggestion accuracy across kept, changed, merges, timing, actors, and vetoes", async () => {
    const db = getDb(ctx.db);
    const t = (offsetMinutes: number) =>
      new Date(Date.UTC(2026, 5, 1, 12, offsetMinutes, 0));

    const makeCategory = (name: string) =>
      insertFieldsFixture(ctx.db, "spendingCategory", { name });
    const [catA, catB, catC, catMergedOld, catMergedNew] = await Promise.all([
      makeCategory("Synthetic cat A"),
      makeCategory("Synthetic cat B"),
      makeCategory("Synthetic cat C"),
      makeCategory("Synthetic merged old"),
      makeCategory("Synthetic merged new"),
    ]);
    if (!catA || !catB || !catC || !catMergedOld || !catMergedNew)
      throw new Error("Missing synthetic categories");

    // Simulate a completed category merge: catMergedOld -> catMergedNew.
    const mergedAt = t(90);
    await db
      .update(spendingCategory)
      .set({ deletedAt: mergedAt })
      .where(eq(spendingCategory.id, catMergedOld.id));
    await db
      .update(entityIdentity)
      .set({ deletedAt: mergedAt, mergedIntoId: catMergedNew.id })
      .where(eq(entityIdentity.id, catMergedOld.id));

    const vendor = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic accuracy vendor",
    });
    const purchase = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: vendor.id,
      displayLabel: "Synthetic accuracy purchase",
      date: "2026-06-01",
    });
    const makeExpense = (
      name: string,
      extra: Partial<Parameters<typeof insertFieldsFixture<"expense">>[2]> = {},
    ) =>
      insertFieldsFixture(ctx.db, "expense", {
        purchaseId: purchase.id,
        name,
        cost: 1200n,
        date: "2026-06-01",
        lineKind: "principal",
        costType: "materials",
        ...extra,
      });

    const saveAi = (
      expenseId: string,
      categoryId: string,
      outcome: "pick" | "guess",
      confidence: number,
      createdAt: Date,
    ) =>
      seedAnswer(
        recordScopeKey("expense", expenseId),
        "spendingCategoryId",
        categoryId,
        {
          createdAt,
          output: {
            proposal: {
              value: categoryId,
              label: null,
              confidence,
              runnerUp: null,
            },
            outcome,
          },
        },
      );

    const saveHistory = (
      expenseId: string,
      categoryId: string,
      confidence: number,
      createdAt: Date,
    ) =>
      seedAnswer(
        recordScopeKey("expense", expenseId),
        "spendingCategoryId",
        categoryId,
        {
          feature: HISTORY_CATEGORY_SUGGESTION_FEATURE,
          producer: "source",
          promptVersion: HISTORY_CATEGORY_SUGGESTION_PROMPT_VERSION,
          createdAt,
          output: {
            proposal: {
              value: categoryId,
              label: null,
              confidence,
              runnerUp: null,
            },
            outcome: "guess",
            evidenceCount: 3,
          },
        },
      );

    const setCategoryDecision = async (
      expenseId: string,
      categoryId: string,
      at: Date,
      actorKind: "member" | "system" | "agent" = "member",
    ) => {
      await db.insert(decision).values({
        channel: "assignment",
        kind: "set",
        subject: recordScopeKey("expense", expenseId),
        slot: "spendingCategoryId",
        field: "spendingCategoryId",
        value: categoryId,
        actorKind,
        actorId: actorKind === "member" ? ctx.actor.userId : null,
        at,
      });
    };

    const vetoCategory = async (
      expenseId: string,
      categoryId: string,
      at: Date,
    ) => {
      await db.insert(decision).values({
        channel: "veto",
        kind: "veto",
        subject: recordScopeKey("expense", expenseId),
        slot: `spendingCategoryId\u001f${categoryId}`,
        field: "spendingCategoryId",
        value: categoryId,
        actorKind: "member",
        actorId: ctx.actor.userId,
        at,
      });
    };

    // 1. AI pick kept by member.
    const aiKept = await makeExpense("ai kept");
    await saveAi(aiKept.id, catA.id, "pick", 0.9, t(1));
    await setCategoryDecision(aiKept.id, catA.id, t(5));

    // 2. AI pick beats stronger history guess; member changes it, then later
    //    edits back to AI's category — must count once using the first set.
    const aiChanged = await makeExpense("ai changed");
    await saveHistory(aiChanged.id, catB.id, 0.9, t(1));
    await saveAi(aiChanged.id, catA.id, "pick", 0.4, t(2));
    await setCategoryDecision(aiChanged.id, catB.id, t(5));
    await setCategoryDecision(aiChanged.id, catA.id, t(10));

    // 3. History wins an equal-confidence guess tie; member keeps it.
    //    A later AI pick after the member decision must not override history.
    const historyKept = await makeExpense("history kept");
    await saveAi(historyKept.id, catA.id, "guess", 0.8, t(1));
    await saveHistory(historyKept.id, catB.id, 0.8, t(2));
    await setCategoryDecision(historyKept.id, catB.id, t(5));
    await saveAi(historyKept.id, catC.id, "pick", 0.95, t(10));

    // 4. History guess wins over weaker AI guess; member changes it.
    const historyChanged = await makeExpense("history changed");
    await saveAi(historyChanged.id, catB.id, "guess", 0.5, t(1));
    await saveHistory(historyChanged.id, catA.id, 0.7, t(2));
    await setCategoryDecision(historyChanged.id, catC.id, t(5));

    // 5. Merged category: AI suggested the merged-away category, member chose the survivor.
    const mergedSuggested = await makeExpense("merged suggested");
    await saveAi(mergedSuggested.id, catMergedOld.id, "pick", 0.85, t(1));
    await setCategoryDecision(mergedSuggested.id, catMergedNew.id, t(5));

    // 6. Merged category: history suggested the survivor, member chose the merged-away one.
    const mergedChosen = await makeExpense("merged chosen");
    await saveHistory(mergedChosen.id, catMergedNew.id, 0.85, t(1));
    await setCategoryDecision(mergedChosen.id, catMergedOld.id, t(5));

    // 7. Categorized before any suggestion existed (blind AI answer came later).
    const setBeforeSuggestion = await makeExpense("set before suggestion");
    await setCategoryDecision(setBeforeSuggestion.id, catA.id, t(1));
    await saveAi(setBeforeSuggestion.id, catA.id, "pick", 0.95, t(5));

    // 8. Categorized before any suggestion existed, then re-edited after blind AI answer.
    const setBeforeThenEdited = await makeExpense("set before then edited");
    await setCategoryDecision(setBeforeThenEdited.id, catA.id, t(1));
    await saveAi(setBeforeThenEdited.id, catB.id, "pick", 0.95, t(5));
    await setCategoryDecision(setBeforeThenEdited.id, catB.id, t(10));

    // 9. Automatic / import decision (system) must not count.
    const systemAuto = await makeExpense("system auto");
    await saveAi(systemAuto.id, catA.id, "pick", 0.9, t(1));
    await setCategoryDecision(systemAuto.id, catA.id, t(5), "system");

    // 10. System decision followed by member edit: suggestion was no longer showing.
    const systemThenMember = await makeExpense("system then member");
    await saveAi(systemThenMember.id, catA.id, "pick", 0.9, t(1));
    await setCategoryDecision(systemThenMember.id, catB.id, t(5), "system");
    await setCategoryDecision(systemThenMember.id, catA.id, t(10), "member");

    // 11. Agent decision must not count.
    const agentAuto = await makeExpense("agent auto");
    await saveHistory(agentAuto.id, catA.id, 0.8, t(1));
    await setCategoryDecision(agentAuto.id, catA.id, t(5), "agent");

    // 12. Below-baseline guess (< 0.10) never showed a suggestion.
    const belowBaseline = await makeExpense("below baseline");
    await saveAi(belowBaseline.id, catA.id, "guess", 0.05, t(1));
    await setCategoryDecision(belowBaseline.id, catA.id, t(5));

    // 13. Rejecting (vetoing) a suggestion and picking another category counts
    //     as reviewed and changed (not kept).
    const rejectedThenPicked = await makeExpense("rejected then picked");
    await saveAi(rejectedThenPicked.id, catA.id, "pick", 0.9, t(1));
    await vetoCategory(rejectedThenPicked.id, catA.id, t(3));
    await setCategoryDecision(rejectedThenPicked.id, catB.id, t(5));

    // 14. Expense whose category comes from a product mapping never showed a
    //     suggestion: an AI answer + member override must not count.
    const mappedProdCategory = await insertFieldsFixture(
      ctx.db,
      "productCategory",
      {
        name: "Synthetic mapped product category",
        spendingCategoryMode: "mapped",
        spendingCategoryId: catA.id,
      },
    );
    const mappedProduct = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic mapped product",
      categoryId: mappedProdCategory.id,
    });
    const productMappedExpense = await makeExpense("product mapped", {
      productId: mappedProduct.id,
    });
    await saveAi(productMappedExpense.id, catB.id, "pick", 0.95, t(1));
    await setCategoryDecision(productMappedExpense.id, catC.id, t(5));

    // 15. Expense with a blocked product mapping never shows a suggestion.
    const blockedProdCategory = await insertFieldsFixture(
      ctx.db,
      "productCategory",
      {
        name: "Synthetic blocked product category",
        spendingCategoryMode: "blocked",
      },
    );
    const blockedProduct = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic blocked product",
      categoryId: blockedProdCategory.id,
    });
    const blockedExpense = await makeExpense("blocked mapping", {
      productId: blockedProduct.id,
    });
    await saveAi(blockedExpense.id, catA.id, "pick", 0.95, t(1));
    await setCategoryDecision(blockedExpense.id, catA.id, t(5));

    // 16. Soft-deleted expense must not count.
    const deletedExpense = await makeExpense("deleted expense");
    await saveAi(deletedExpense.id, catA.id, "pick", 0.9, t(1));
    await setCategoryDecision(deletedExpense.id, catA.id, t(5));
    await db
      .update(expense)
      .set({ deletedAt: t(20) })
      .where(eq(expense.id, deletedExpense.id));
    await db
      .update(entityIdentity)
      .set({ deletedAt: t(20) })
      .where(eq(entityIdentity.id, deletedExpense.id));

    const expenseRow = await coverage("expense.spendingCategoryId");
    expect(expenseRow.accuracy).toEqual({
      ai: { reviewed: 4, kept: 2 },
      history: { reviewed: 3, kept: 2 },
    });
    expect((await coverage("product.brandId")).accuracy).toBeNull();
  });

  it("plans the accuracy query without per-row recomputation on 10,000 synthetic expenses before and after ANALYZE", async () => {
    const db = getDb(ctx.db);
    const catA = await insertFieldsFixture(ctx.db, "spendingCategory", {
      name: "Synthetic bench cat A",
    });
    const catB = await insertFieldsFixture(ctx.db, "spendingCategory", {
      name: "Synthetic bench cat B",
    });
    const vendor = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic bench vendor",
    });
    const purchase = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: vendor.id,
      displayLabel: "Synthetic bench purchase",
      date: "2026-06-01",
    });

    // Seed 10,000 synthetic expenses with AI + history answers, decisions, and
    // unrelated Decision/Answer noise rows to catch full-table or per-row scans.
    await db.execute(sql`
      WITH seeded AS (
        SELECT
          gen_random_uuid() AS id,
          'EXP-B' || lpad(n::text, 5, '0') AS shortcode,
          n
        FROM generate_series(1, 10000) n
      ), ins_entity AS (
        INSERT INTO "Entity" (id, kind, shortcode)
        SELECT id, ${entitySchema.enum.expense}, shortcode FROM seeded
      ), ins_expense AS (
        INSERT INTO "Expense" (id, shortcode, "purchaseId", name, "costMinor", date, "lineKind", "costType", trade)
        SELECT id, shortcode, ${purchase.id}::uuid, 'Synthetic line ' || n, 500, '2026-06-01',
          ${expenseLineKindSchema.enum.principal}, ${costTypeSchema.enum.materials}, ${tradeSchema.enum.other}
        FROM seeded
      ), ins_ai AS (
        INSERT INTO "Answer" ("inputHash", feature, producer, "promptVersion", output, field, "recordKey", "createdAt")
        SELECT
          'bench:ai:' || n,
          ${FIELD_SUGGESTION_FEATURE.feature},
          ${answerProducer.enum.model},
          ${FIELD_SUGGESTION_FEATURE.promptVersion},
          jsonb_build_object(
            'outcome', CASE WHEN n % 3 = 0 THEN ${suggestionAnswer.enum.pick}::text ELSE ${suggestionAnswer.enum.guess}::text END,
            'proposal', jsonb_build_object(
              'value', CASE WHEN n % 2 = 0 THEN ${catA.id}::text ELSE ${catB.id}::text END,
              'confidence', CASE WHEN n % 3 = 0 THEN 0.9 ELSE 0.5 END
            )
          ),
          'spendingCategoryId',
          'expense:' || id::text,
          timestamp '2026-06-01 12:00:00'
        FROM seeded
      ), ins_hist AS (
        INSERT INTO "Answer" ("inputHash", feature, producer, "promptVersion", output, field, "recordKey", "createdAt")
        SELECT
          'bench:hist:' || n,
          ${HISTORY_CATEGORY_SUGGESTION_FEATURE},
          ${answerProducer.enum.source},
          ${HISTORY_CATEGORY_SUGGESTION_PROMPT_VERSION},
          jsonb_build_object(
            'outcome', ${suggestionAnswer.enum.guess}::text,
            'evidenceCount', 2,
            'proposal', jsonb_build_object(
              'value', ${catB.id}::text,
              'confidence', 0.7
            )
          ),
          'spendingCategoryId',
          'expense:' || id::text,
          timestamp '2026-06-01 12:01:00'
        FROM seeded
        WHERE n % 2 = 0
      ), ins_noise_answers AS (
        INSERT INTO "Answer" ("inputHash", feature, producer, "promptVersion", output, field, "recordKey", "createdAt")
        SELECT
          'bench:noise-ans:' || n,
          ${FIELD_SUGGESTION_FEATURE.feature},
          ${answerProducer.enum.model},
          ${FIELD_SUGGESTION_FEATURE.promptVersion},
          jsonb_build_object('outcome', ${suggestionAnswer.enum.none}::text, 'proposal', NULL),
          'categoryId',
          'product:' || gen_random_uuid()::text,
          timestamp '2026-06-01 12:00:00'
        FROM generate_series(1, 10000) n
      ), ins_noise_decisions AS (
        INSERT INTO "Decision" (id, channel, subject, slot, field, kind, value, "actorKind", "actorId", at)
        SELECT
          gen_random_uuid(),
          ${decisionChannel.enum.assignment},
          'product:' || gen_random_uuid()::text,
          'categoryId',
          'categoryId',
          ${decisionKind.enum.set},
          to_jsonb(${catA.id}::text),
          ${decisionActorKind.enum.member},
          NULL,
          timestamp '2026-06-01 12:05:00'
        FROM generate_series(1, 10000) n
      )
      INSERT INTO "Decision" (id, channel, subject, slot, field, kind, value, "actorKind", "actorId", at)
      SELECT
        gen_random_uuid(),
        ${decisionChannel.enum.assignment},
        'expense:' || id::text,
        'spendingCategoryId',
        'spendingCategoryId',
        ${decisionKind.enum.set},
        to_jsonb(CASE WHEN n % 4 = 0 THEN ${catB.id}::text ELSE ${catA.id}::text END),
        CASE WHEN n % 10 = 0 THEN ${decisionActorKind.enum.system} ELSE ${decisionActorKind.enum.member} END,
        NULL,
        CASE WHEN n % 15 = 0 THEN timestamp '2026-06-01 11:00:00' ELSE timestamp '2026-06-01 12:05:00' END
      FROM seeded
      WHERE n <= 6000`);

    type PlanNode = {
      "Node Type": string;
      "Relation Name"?: string;
      "Actual Loops": number;
      "Actual Rows": number;
      Plans?: PlanNode[];
    };
    const planNodeSchema: ParseableSchema<PlanNode> = z.lazy(() =>
      z.object({
        "Node Type": z.string(),
        "Relation Name": z.string().optional(),
        "Actual Loops": z.number(),
        "Actual Rows": z.number(),
        Plans: z.array(planNodeSchema).optional(),
      }),
    );
    const explainSchema = z.array(
      z.object({
        Plan: planNodeSchema,
        "Execution Time": z.number(),
      }),
    );
    const assertNoPerRowRecompute = (root: PlanNode) => {
      const walk = (node: PlanNode) => {
        if (
          (node["Node Type"] === "CTE Scan" ||
            node["Node Type"] === "Subquery Scan") &&
          node["Actual Loops"] > 1
        ) {
          throw new Error(
            `Per-row ${node["Node Type"]} (${node["Actual Loops"]} loops)`,
          );
        }
        if (
          (node["Node Type"] === "Seq Scan" ||
            node["Node Type"].includes("Index")) &&
          node["Actual Loops"] > 1 &&
          node["Actual Rows"] > 100
        ) {
          throw new Error(
            `Broad per-row ${node["Node Type"]} on ${node["Relation Name"] ?? "unknown"} (${node["Actual Rows"]} rows x ${node["Actual Loops"]} loops)`,
          );
        }
        node.Plans?.forEach(walk);
      };
      walk(root);
    };

    const explainRun = async () => {
      const res = await unwrapDb(ctx.db).execute(
        sql`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${expenseCategorySuggestionAccuracySql()}`,
        "objects",
      );
      const entry = explainSchema.parse(res[0]?.["QUERY PLAN"])[0]!;
      assertNoPerRowRecompute(entry.Plan);
      return entry["Execution Time"];
    };

    const unanalyzedMs = await explainRun();
    await db.execute(
      sql`ANALYZE "Entity", "Expense", "Answer", "Decision", "DecisionCurrentState", "SpendingCategory", "Purchase", "Vendor", "Product", "ProductCategory"`,
    );
    const analyzedMs = await explainRun();

    expect(unanalyzedMs).toBeLessThan(2_000);
    expect(analyzedMs).toBeLessThan(2_000);

    const row = await coverage("expense.spendingCategoryId");
    expect(
      (row.accuracy?.ai.reviewed ?? 0) + (row.accuracy?.history.reviewed ?? 0),
    ).toBe(5_200);
  });
});
