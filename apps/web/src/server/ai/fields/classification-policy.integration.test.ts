import {
  fieldSuggestionsInput,
  financeCategoryApplyInput,
  type FieldSuggestionsInput,
} from "@cubby/schemas/ai";
import { parseEntityId, parseShortcodeFor } from "@cubby/schemas/identifiers";
import type { Trade } from "@cubby/schemas/project";
import { INCLUDED_DECISION_MODEL } from "@cubby/schemas/values/ai/models";
import { moneyToMinor } from "@cubby/schemas/values/money";
import { fromPartial } from "@total-typescript/shoehorn";
import { eq } from "drizzle-orm";
import { taxonomyShortcode } from "tooling/test/product-category-fixtures";
import { expectStatementBudget } from "tooling/test/statement-budget";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it, vi } from "vite-plus/test";
import { z } from "zod";

import { deleteExpensesWithPurchaseEffects } from "~/domains/expense/server/repo/crud";
import {
  applyFinanceCategorySuggestion,
  loadFinanceSuggestionContext,
} from "~/domains/financial-transaction/server/repo/finance-suggestion-context";
import { updateFinancialTransaction } from "~/domains/financial-transaction/server/repo/financial-transaction";
import {
  insertPurchaseEventRows,
  rejectPurchaseEventWhere,
  updatePurchaseEventWhere,
} from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import { createProductCategory } from "~/domains/product-category/server/repo/product-category";
import { updateProduct } from "~/domains/product/server/repo/crud";
import { ensureRun } from "~/domains/run/server/repo/ensure-run";
import {
  prepareSuggestionClassification,
  type SuggestionClassification,
} from "~/domains/spending-category/server/repo/classification-field-policy";
import {
  findOrCreateVendor,
  updateVendor,
} from "~/domains/vendor/server/repo/vendor";
import { loadVendorSuggestionContext } from "~/domains/vendor/server/repo/vendor-suggestion-context";
import type { DecisionPort } from "~/server/ai/decision-model";
import {
  insertFieldsFixture as insertWithShortcode,
  setFieldsFixture,
} from "~/server/ai/fields/fields.fixtures";
import { withCfEnv } from "~/server/cf-env";
import { getDb, withTransactionDatabase } from "~/server/db/helpers/core";
import {
  expense,
  externalSource,
  sourceTransactionRecord,
  financialTransaction,
  product,
  purchase as purchaseTable,
  spendingCategory,
  run as runTable,
  vendor as vendorTable,
} from "~/server/db/schema";
import { entityKernelContextSchema } from "~/server/entity-kernel/adapter";
import { logAuditEntry } from "~/server/generic/audit-log/repo/audit-log";
import { captureBackgroundQueue } from "~/server/testing/background-queue";
import {
  createProductFixture,
  makeProductInput,
} from "~/server/testing/repo.fixtures";
import { createTestRequestContext } from "~/server/testing/request-context";
import { executeBackgroundJobV4 } from "~/server/workflows/background-tasks/dispatch-v4";

import { runFieldFillJob } from "./fill-job";
import { prepareFieldQuestions } from "./produce";
import type { ReferenceSuggestSpec } from "./registry";
import { applyDirectFieldAuthorityAction } from "./repo/direct-field-actions";
import { readFieldGuess } from "./repo/field-origin";
import { fieldsPlanOf } from "./repo/plan";
import { readResearchBasis } from "./research-record";
import { suggestFields } from "./suggest";

type Candidate = { id: string; title: string };

// A fixed one-ingredient roster: the gate under test runs before any roster.
const ingredientSpec: ReferenceSuggestSpec<Candidate> = {
  kind: "reference",
  entity: "ingredient",
  rules: "Pick the ingredient.",
  maxCandidates: 10,
  roster: async () => [{ id: "ING-4K7M", title: "jasmine rice" }],
  idOf: (c) => c.id,
  labelOf: (c) => c.title,
  renderLine: (c) => `${c.id} | ${c.title}`,
  subject: (basis) => `Product: ${basis.name ?? ""}`,
};

const pickFirst = () =>
  vi.fn<DecisionPort>(async (input) => {
    const keys = Object.keys(input.questions.selection.criteria);
    const choice = keys[0]!;
    return {
      answers: {
        selection: {
          type: "choice",
          choice,
          confidence: 0.99,
          probabilities: Object.fromEntries(
            keys.map((key) => [
              key,
              key === choice ? 0.99 : 0.01 / (keys.length - 1),
            ]),
          ),
        },
      },
    };
  });

// Failure modes: the decision model offers an ingredient for a Product whose recorded
// category's feature refuses one (accepting it would silently refile a tool
// under Food); the gate ignores a feature inherited from an ancestor; the
// gate blocks an unclassified Product, which the ingredient link classifies.
describe("decision targets follow classification field policies", () => {
  const ctx = withTestDb();

  it("excludes the target expense from its own project dates and trade counts", async () => {
    const runId = await ensureRun(ctx.db, ctx.actor, { purpose: "ai_suggest" });
    const project = await insertWithShortcode(ctx.db, "project", {
      name: "Synthetic workshop",
    });
    const second = await insertWithShortcode(ctx.db, "project", {
      name: "Synthetic garage",
    });
    const vendor = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic hardware",
    });
    const purchase = await insertWithShortcode(ctx.db, "purchase", {
      vendorId: vendor.id,
      date: "2026-01-01",
    });
    const line = (name: string, date: string, trade: Trade) =>
      insertWithShortcode(ctx.db, "expense", {
        name,
        date,
        trade,
        projectId: project.id,
        purchaseId: purchase.id,
        lineKind: "principal",
        cost: 200n,
        costType: "materials",
      });
    await line("Independent fixture", "2026-01-01", "plumbing");
    const target = await line("Synthetic panel", "2026-02-02", "electrical");
    const ask = async (entityId?: string) => {
      const decisionPort = pickFirst();
      await suggestFields(
        ctx.db,
        { runId },
        {
          entity: "expense",
          entityId,
          basisMode: "provided",
          targets: ["projectId"],
          basis: {
            lineKind: "principal",
            name: "Synthetic panel",
            date: "2026-02-02",
          },
        },
        { decisionPort },
      );
      expect(decisionPort).toHaveBeenCalledOnce();
      return decisionPort.mock.calls[0]![0].questions.selection.criteria;
    };
    const before = await ask(target.shortcode);
    await setFieldsFixture(ctx.db, "expense", target.id, {
      projectId: second.id,
    });
    expect(await ask(target.shortcode)).toEqual(before);
    expect(Object.values(await ask()).join(" ")).toContain("2026-02-02");
    expect(Object.values(before).join(" ")).toContain("Plumbing 1");
  });

  async function suggestIngredient(
    categoryId: string | null,
    classification?: SuggestionClassification,
  ) {
    const runId = await ensureRun(ctx.db, ctx.actor, { purpose: "ai_suggest" });
    const decisionPort = pickFirst();
    const input: FieldSuggestionsInput = {
      entity: "product",
      basisMode: "provided",
      targets: ["ingredientId"],
      basis: { name: "Example jasmine rice 2 lb", categoryId },
    };
    const result = await suggestFields(ctx.db, { runId }, input, {
      decisionPort,
      classification,
      registry: { "product.ingredientId": ingredientSpec },
    });
    return { result, decisionPort };
  }

  it("never asks for a field the recorded category refuses", async () => {
    const { result, decisionPort } = await suggestIngredient(
      taxonomyShortcode("tools"),
    );
    expect(result.outcomes?.ingredientId).toEqual({
      kind: "skipped",
      reason: "no_candidates",
    });
    expect(result.suggestions.ingredientId ?? null).toBeNull();
    expect(decisionPort).not.toHaveBeenCalled();
  });

  it("asks under a category that inherits the admitting feature", async () => {
    const rice = await createProductCategory(
      ctx.db,
      {
        spendingCategoryId: null,
        spendingCategoryMode: "inherit",
        name: "Example rice",
        aliases: [],
        description: null,
        parentId: taxonomyShortcode("food"),
        sortOrder: 0,
        feature: null,
      },
      ctx.actor,
    );
    const codes = [
      rice.output.id,
      taxonomyShortcode("tools"),
      rice.output.id.toLowerCase(),
      rice.output.id.replace(/[^-]+$/, "ZZZZ"),
      null,
    ];
    const targets = [...codes, ...codes].map((categoryId) => ({
      entity: "product",
      field: "ingredientId",
      basis: { categoryId },
    }));
    const classification = await expectStatementBudget(
      async () => {
        const admits = await prepareSuggestionClassification(ctx.db, targets);
        expect(await Promise.all(targets.map(admits))).toEqual([
          true,
          false,
          true,
          true,
          false,
          true,
          false,
          true,
          true,
          false,
        ]);
        return admits;
      },
      { statements: 1, parameters: 1 },
    );

    const { result, decisionPort } = await suggestIngredient(
      rice.output.id,
      classification,
    );
    expect(decisionPort).toHaveBeenCalled();
    expect(result.suggestions.ingredientId?.value).toBe("ING-4K7M");
  });

  // Failure mode: Cubby asks an uncategorised Product a food-only question
  // and guesses an ingredient for a jacket.
  it("does not ask an unclassified Product a field its classification refuses by default", async () => {
    const { result, decisionPort } = await suggestIngredient(null);
    expect(decisionPort).not.toHaveBeenCalled();
    expect(result.suggestions.ingredientId).toBeNull();
  });
});

// Failure modes: linked receipt evidence omitted; proposing writes before review;
// changed Product or line evidence still permits a reviewed category to overwrite
// the authoritative Expense; retired or sibling lines leak into its proposal.
describe("reviewed linked finance category suggestions", () => {
  const ctx = withTestDb();
  async function fixture() {
    const category = await insertWithShortcode(ctx.db, "spendingCategory", {
      name: "Fixture clothing",
    });
    const explicit = await insertWithShortcode(ctx.db, "spendingCategory", {
      name: "Fixture explicit",
    });
    const vendor = await insertWithShortcode(ctx.db, "vendor", {
      name: "Fixture mixed shop",
    });
    const purchase = await insertWithShortcode(ctx.db, "purchase", {
      vendorId: vendor.id,
      date: "2026-09-01",
    });
    const good = await createProductFixture(
      ctx.db,
      makeProductInput({
        name: "Fixture black crew shirt",
        brandId: await findOrCreateVendor(ctx.db, "Fixture apparel"),
      }),
      ctx.actor,
    );
    const line = await insertWithShortcode(ctx.db, "expense", {
      lineKind: "principal",
      name: "Fixture crew shirt line",
      cost: 2999n,
      date: "2026-09-01",
      costType: "materials",
      trade: "other",
      purchaseId: purchase.id,
      productId: good.entityId,
      productQuantity: 2,
    });
    const party = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Fixture member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const account = await insertWithShortcode(ctx.db, "financialAccount", {
      name: "Fixture card",
      identity: { kind: "credit_card", network: "visa" },
      ledgerPartyId: party.id,
    });
    const charge = await insertWithShortcode(ctx.db, "financialTransaction", {
      accountId: account.id,
      kind: "purchase",
      status: "posted",
      amount: moneyToMinor(29.99),
      rawDescription: "Fixture apparel checkout",
      postedDate: "2026-09-01",
      spendingCategoryId: explicit.id,
    });
    const [allocation] = await insertPurchaseEventRows(
      ctx.db,
      "FinancialTransactionAllocation",
      {
        transactionId: charge.id,
        purchaseId: purchase.id,
        amountMinor: moneyToMinor(29.99),
      },
    );
    if (!allocation) throw new Error("Missing fixture allocation");
    const decisionPort = vi.fn<DecisionPort>(async (input) => {
      const entries = Object.entries(input.questions.selection.criteria);
      // Choices name categories by path; a rename must still find this one.
      const [current] = await getDb(ctx.db)
        .select({ name: spendingCategory.name })
        .from(spendingCategory)
        .where(eq(spendingCategory.id, category.id));
      const choice = entries.find(([, label]) => label === current?.name);
      if (!choice) throw new Error("Missing fixture category choice");
      return {
        answers: {
          selection: {
            type: "choice",
            choice: choice[0],
            confidence: 0.96,
            probabilities: Object.fromEntries(
              entries.map(([key]) => [
                key,
                key === choice[0] ? 0.96 : 0.04 / (entries.length - 1),
              ]),
            ),
          },
        },
      };
    });
    const runId = await ensureRun(ctx.db, ctx.actor, { purpose: "ai_suggest" });
    const suggest = (
      entity: "purchase" | "expense" | "vendor" = "expense",
      entityId: string = line.shortcode,
    ) =>
      suggestFields(
        ctx.db,
        { runId },
        fieldSuggestionsInput.parse({
          entity,
          entityId,
          basisMode: "provided",
          targets:
            entity === "vendor"
              ? ["defaultSpendingCategoryId", "spendingProfile"]
              : ["spendingCategoryId"],
          basis: { merchant: "Unsaved misleading restaurant" },
        }),
        { decisionPort },
      );
    const context = entityKernelContextSchema.parse({
      ...createTestRequestContext(ctx.db),
      actorContext: ctx.actor,
    });
    return {
      vendor,
      category,
      explicit,
      purchase,
      good,
      line,
      account,
      charge,
      allocation,
      decisionPort,
      suggest,
      context,
    };
  }
  it.each(["expense", "purchase"] as const)(
    "isolates %s category from its own inputs",
    async (entity) => {
      const f = await fixture();
      const code =
        entity === "expense" ? f.line.shortcode : f.purchase.shortcode;
      const before = (await f.suggest(entity, code)).suggestions
        .spendingCategoryId;
      const prior = f.decisionPort.mock.calls.at(-1)?.[0].state;
      expect(prior).toBeTruthy();
      if (entity === "expense")
        await updatePurchaseEventWhere(
          ctx.db,
          "expense",
          { spendingCategoryId: f.explicit.id },
          eq(expense.id, f.line.id),
        );
      else
        await updatePurchaseEventWhere(
          ctx.db,
          "purchase",
          { spendingCategoryId: f.explicit.id },
          eq(purchaseTable.id, f.purchase.id),
        );
      const after = (await f.suggest(entity, code)).suggestions
        .spendingCategoryId;
      const state = f.decisionPort.mock.calls.at(-1)?.[0].state;
      expect(f.decisionPort).toHaveBeenCalledTimes(2);
      expect(after?.financeReview?.fingerprint).toBeTruthy();
      expect(before?.financeReview?.fingerprint).not.toBe(
        after?.financeReview?.fingerprint,
      );
      expect(state).toBe(prior);

      // Forwarding a saved child override in basis must not suppress an
      // ancestor spending category pick on interactive suggestFields.
      const child = await insertWithShortcode(ctx.db, "spendingCategory", {
        name: "Fixture shirts",
        parentId: f.category.id,
        itemizationExpectation: "unknown",
        productExpectation: "unknown",
      });
      if (entity === "expense")
        await updatePurchaseEventWhere(
          ctx.db,
          "expense",
          { spendingCategoryId: child.id },
          eq(expense.id, f.line.id),
        );
      else
        await updatePurchaseEventWhere(
          ctx.db,
          "purchase",
          { spendingCategoryId: child.id },
          eq(purchaseTable.id, f.purchase.id),
        );
      const runId = await ensureRun(ctx.db, ctx.actor, {
        purpose: "ai_suggest",
      });
      const ancestorOut = await suggestFields(
        ctx.db,
        { runId },
        fieldSuggestionsInput.parse({
          entity,
          entityId: code,
          basisMode: "provided",
          targets: ["spendingCategoryId"],
          basis: { spendingCategoryId: child.shortcode },
        }),
        { decisionPort: f.decisionPort },
      );
      expect(ancestorOut.suggestions.spendingCategoryId?.value).toBe(
        f.category.shortcode,
      );
    },
  );

  it.each(["expense", "purchase"] as const)(
    "uses live payment evidence for %s and invalidates stale reviews",
    async (entity) => {
      const f = await fixture();
      const code =
        entity === "expense" ? f.line.shortcode : f.purchase.shortcode;
      const read = async () => {
        const result = await f.suggest(entity, code);
        const review = result.suggestions.spendingCategoryId?.financeReview;
        if (!review) throw new Error("Missing linked review");
        return { review, state: f.decisionPort.mock.calls.at(-1)![0].state };
      };
      const before = await read();
      expect(before.state).toContain("Fixture apparel checkout");
      expect(before.state).toContain('"amount":29.99');
      expect(before.state).not.toContain(f.charge.shortcode);
      await setFieldsFixture(ctx.db, "financialTransaction", f.charge.id, {
        spendingCategoryId: null,
      });
      expect(await read()).toEqual(before);
      await setFieldsFixture(ctx.db, "financialTransaction", f.charge.id, {
        notes: "   ",
      });
      expect(await read()).toEqual(before);
      await setFieldsFixture(ctx.db, "financialTransaction", f.charge.id, {
        notes: "  Uniform repair  ",
      });
      const noted = await read();
      expect(noted.state).toContain('"notes":"Uniform repair"');
      expect(noted.review.fingerprint).not.toBe(before.review.fingerprint);
      await setFieldsFixture(ctx.db, "financialTransaction", f.charge.id, {
        rawDescription: "Revised bank descriptor",
      });
      const changed = await read();
      expect(changed.state).toContain("Revised bank descriptor");
      expect(changed.review.fingerprint).not.toBe(noted.review.fingerprint);
      await expect(
        applyFinanceCategorySuggestion(
          f.context,
          financeCategoryApplyInput.parse({
            ...before.review,
            spendingCategoryId: f.category.shortcode,
          }),
        ),
      ).rejects.toThrow(/changed.*review again/i);
      await setFieldsFixture(ctx.db, "financialTransaction", f.charge.id, {
        status: "void",
      });
      const voided = await read();
      expect(voided.state).not.toContain("Revised bank descriptor");
      expect(voided.state).not.toContain("Uniform repair");
    },
  );

  it("dispatches one category review per purchase and line after the receipt commits", async () => {
    const { vendor, category } = await fixture();
    const queue = captureBackgroundQueue();
    const jobs = () =>
      queue.messages.filter((m) => "kind" in m && m.kind === "field_fill");
    try {
      const { order, line } = await withTransactionDatabase(
        ctx.db,
        async (tx) => {
          const [order] = await insertPurchaseEventRows(tx, "purchase", {
            vendorId: vendor.id,
            date: "2026-09-02",
          });
          if (!order) throw new Error("Missing synthetic order");
          const [line] = await insertPurchaseEventRows(tx, "expense", {
            purchaseId: order.id,
            date: "2026-09-02",
            name: "Synthetic rain jacket",
            cost: moneyToMinor(42),
            lineKind: "principal",
            costType: "materials",
            trade: "other",
          });
          if (!line) throw new Error("Missing synthetic line");
          expect(jobs()).toEqual([]);
          return { order, line };
        },
      );
      const field = "spendingCategoryId";
      const produce = vi.fn(async () => ({
        proposal: {
          value: category.id,
          label: category.name,
          confidence: 1,
          runnerUp: null,
        },
        outcome: "pick",
      }));
      for (const [entity, recordId] of [
        ["purchase", order.id],
        ["expense", line.id],
      ] as const) {
        const matching = jobs().filter(
          (m) =>
            m.entity === entity &&
            m.recordId === recordId &&
            m.fields?.includes(field),
        );
        expect(matching).toHaveLength(1);
        const job = matching[0];
        if (!job) throw new Error("Missing review job");
        const run = () => runFieldFillJob(ctx.db, job, { produce });
        const [review] = await run();
        expect(review).toMatchObject({ field, result: "review" });
        expect(await run()).toEqual([review]);
        expect(
          await readFieldGuess(ctx.db, entity, recordId, field),
        ).toMatchObject({ value: category.shortcode });
      }
      expect(produce).toHaveBeenCalledTimes(2);
    } finally {
      queue.restore();
    }
  });

  it("withholds oversized receipts before interactive or background inference", async () => {
    const f = await fixture();
    await insertPurchaseEventRows(
      ctx.db,
      "expense",
      Array.from({ length: 200 }, (_, n) => ({
        purchaseId: f.purchase.id,
        name: `Fixture item ${n}`,
        date: "2026-09-01",
        cost: moneyToMinor(1),
        lineKind: "principal" as const,
        costType: "materials" as const,
        trade: "other" as const,
      })),
    );
    const produce = vi.fn(async () => ({ proposal: null, outcome: "none" }));
    for (const [entity, record, fields] of [
      ["vendor", f.vendor, ["spendingProfile", "defaultSpendingCategoryId"]],
      ["purchase", f.purchase, ["spendingCategoryId"]],
      ["expense", f.line, ["spendingCategoryId"]],
    ] as const) {
      const result = await f.suggest(entity, record.shortcode);
      const outcomes = await runFieldFillJob(
        ctx.db,
        { entity, recordId: record.id, fields },
        { produce },
      );
      expect(outcomes).toHaveLength(fields.length);
      for (const field of fields) {
        expect(result.outcomes?.[field]).toMatchObject({
          kind: "skipped",
          reason: "evidence_limit",
        });
        expect(outcomes).toContainEqual({
          field,
          inputHash: null,
          result: "skipped",
          reason: expect.stringMatching(/evidence limit/i),
        });
      }
    }
    expect(produce).not.toHaveBeenCalled();
    expect(f.decisionPort).not.toHaveBeenCalled();
  });

  it.each(["vendor", "expense", "purchase"] as const)(
    "refreshes %s predictions under overrides without granting a finance write",
    async (entity) => {
      const f = await fixture();
      const recordId =
        entity === "vendor"
          ? f.vendor.id
          : entity === "expense"
            ? f.line.id
            : f.purchase.id;
      const field =
        entity === "vendor"
          ? "defaultSpendingCategoryId"
          : "spendingCategoryId";
      const guess = () => readFieldGuess(ctx.db, entity, recordId, field);
      expect(fieldsPlanOf(entity)?.writes).not.toContain(field);
      const prepared: string[] = [];
      const run = () =>
        runFieldFillJob(
          ctx.db,
          { entity, recordId, fields: [field] },
          {
            produce: async (input) => {
              const [request] = await prepareFieldQuestions(ctx.db, [input]);
              if (!request?.questions.length)
                throw new Error("Missing prepared finance question");
              expect(input.row).not.toHaveProperty(field);
              expect(
                request.questions.every(
                  (q) => q.model === INCLUDED_DECISION_MODEL,
                ),
              ).toBe(true);
              prepared.push(JSON.stringify(request.questions));
              return {
                proposal: {
                  value: f.category.id,
                  label: "Fixture clothing",
                  confidence: 1,
                  runnerUp: null,
                },
                outcome: "pick",
              };
            },
          },
        );
      const [open] = await run();
      expect(open?.result).toBe("review");
      expect(await guess()).toMatchObject({
        value: f.category.shortcode,
        model: INCLUDED_DECISION_MODEL,
        predictedAt: expect.any(String),
      });
      if (entity === "vendor") {
        await setFieldsFixture(ctx.db, entity, recordId, {
          [field]: f.explicit.id,
        });
      } else if (entity === "purchase") {
        await updatePurchaseEventWhere(
          ctx.db,
          "purchase",
          { spendingCategoryId: f.explicit.id },
          eq(purchaseTable.id, f.purchase.id),
        );
      } else {
        await updatePurchaseEventWhere(
          ctx.db,
          "expense",
          { spendingCategoryId: f.explicit.id },
          eq(expense.id, f.line.id),
        );
      }
      expect(await run()).toMatchObject([
        { result: "kept", inputHash: open?.inputHash },
      ]);
      expect(prepared).toHaveLength(1);
      expect(await guess()).toMatchObject({ value: f.category.shortcode });
      await getDb(ctx.db)
        .update(spendingCategory)
        .set({ name: "Revised category label" })
        .where(eq(spendingCategory.id, f.category.id));
      expect(await guess()).toBeNull();
      const [refreshed] = await run();
      expect(refreshed?.result).toBe("kept");
      expect(refreshed?.inputHash).not.toBe(open?.inputHash);
      expect(prepared).toHaveLength(2);
      expect(prepared[1]).toContain("Revised category label");
      const table =
        entity === "vendor"
          ? vendorTable
          : entity === "purchase"
            ? purchaseTable
            : expense;
      const [stored] = await getDb(ctx.db)
        .select()
        .from(table)
        .where(eq(table.id, recordId));
      expect(stored).toMatchObject({ [field]: f.explicit.id });
    },
  );

  it("treats the vendor's undecided placeholder as an abstention", async () => {
    const f = await fixture();
    const runId = await ensureRun(ctx.db, ctx.actor, { purpose: "ai_suggest" });
    const decisionPort = pickFirst();
    const result = await suggestFields(
      ctx.db,
      { runId },
      {
        entity: "vendor",
        entityId: f.vendor.shortcode,
        basisMode: "provided",
        targets: ["spendingProfile"],
        basis: { name: "Synthetic shop" },
      },
      { decisionPort },
    );
    expect(
      Object.values(
        decisionPort.mock.calls[0]![0].questions.selection.criteria,
      )[0],
    ).toMatch(/unspecified|insufficient evidence/i);
    expect(result.outcomes?.spendingProfile).toMatchObject({
      kind: "evaluated",
      answer: "none",
    });
    expect(result.suggestions.spendingProfile).toBeNull();
  });

  it("requires finance review for each saved spending field, including the vendor profile", async () => {
    const f = await fixture();
    for (const target of [
      {
        entity: "vendor",
        field: "defaultSpendingCategoryId",
        id: f.vendor.shortcode,
      },
      { entity: "vendor", field: "spendingProfile", id: f.vendor.shortcode },
      {
        entity: "purchase",
        field: "spendingCategoryId",
        id: f.purchase.shortcode,
      },
      { entity: "expense", field: "spendingCategoryId", id: f.line.shortcode },
    ] as const) {
      expect(
        fieldsPlanOf(target.entity)?.fields.find(
          (field) => field.key === target.field,
        ),
      ).toMatchObject({ apply: "review", parents: [] });
      await expect(readResearchBasis(ctx.db, target)).rejects.toThrow(
        /does not fill/,
      );
      for (const action of ["keep", "clear", "release"] as const) {
        await expect(
          applyDirectFieldAuthorityAction(
            ctx.db,
            ctx.actor,
            { ...target, action },
            vi.fn(),
          ),
        ).rejects.toThrow(/spending review/);
      }
    }
  });

  it("keeps only this receipt's signed share of a split refund", async () => {
    const f = await fixture();
    const other = await insertWithShortcode(ctx.db, "purchase", {
      vendorId: f.vendor.id,
      date: "2026-09-02",
    });
    const refund = await insertWithShortcode(ctx.db, "financialTransaction", {
      accountId: f.account.id,
      kind: "refund",
      status: "posted",
      amount: moneyToMinor(-7.25),
      rawDescription: "Fixture combined refund",
      postedDate: "2026-09-03",
    });
    for (const [order, amount] of [
      [f.purchase, -2.25],
      [other, -5],
    ] as const)
      await insertPurchaseEventRows(ctx.db, "FinancialTransactionAllocation", {
        transactionId: refund.id,
        purchaseId: order.id,
        amountMinor: moneyToMinor(amount),
      });
    await f.suggest();
    const state = f.decisionPort.mock.calls.at(-1)![0].state;
    expect(state).toContain("Fixture combined refund");
    expect(state).toContain('"amount":-2.25');
    expect(state).not.toContain('"amount":-5');
    expect(state).not.toContain('"amount":-7.25');
  });

  it("includes other receipt items without copying categories or changing the target", async () => {
    const f = await fixture();
    const read = async () => {
      const result = await f.suggest();
      return {
        fingerprint:
          result.suggestions.spendingCategoryId?.financeReview?.fingerprint,
        state: f.decisionPort.mock.calls.at(-1)![0].state,
      };
    };
    const before = await read();
    const sibling = await insertWithShortcode(ctx.db, "expense", {
      lineKind: "principal",
      name: "Fixture cotton scarf",
      cost: 1250n,
      date: "2026-09-01",
      costType: "materials",
      trade: "other",
      purchaseId: f.purchase.id,
      spendingCategoryId: f.explicit.id,
    });
    const after = await read();
    expect(after.fingerprint).not.toBe(before.fingerprint);
    expect(after.state).toContain("Fixture cotton scarf");
    expect(after.state).toContain('"cost":12.5');
    expect(after.state).not.toContain(sibling.shortcode);
    expect(after.state).not.toContain(f.explicit.name);
    await updatePurchaseEventWhere(
      ctx.db,
      "expense",
      { spendingCategoryId: null },
      eq(expense.id, sibling.id),
    );
    expect(await read()).toEqual(after);
  });

  it.each(["reject", "delete"])(
    "refreshes prior and current expense matches after correction, reset, move and %s",
    async (removal) => {
      const f = await fixture();
      const another = await insertWithShortcode(ctx.db, "purchase", {
        vendorId: f.vendor.id,
        date: "2026-09-02",
      });
      const item = (name: string, productId: typeof f.good.entityId | null) =>
        insertWithShortcode(ctx.db, "expense", {
          purchaseId: another.id,
          name,
          productId,
          cost: 1500n,
          lineKind: "principal",
          costType: "materials",
          date: "2026-09-02",
        });
      const match = await item("Different label", f.good.entityId);
      const other = await item("Fixture crew shirt line", null);
      const messages: unknown[] = [];
      const edit = (
        change:
          | { spendingCategoryId: typeof f.category.id | null }
          | { future: boolean }
          | { economicRole: "vendor" | "reimbursement" }
          | { productId: null; productQuantity: null }
          | "remove",
        rollback = false,
      ) =>
        withCfEnv(
          fromPartial<Env>({
            BACKGROUND_QUEUE: {
              sendBatch: async (batch: Iterable<{ body: unknown }>) => {
                for (const { body } of batch) messages.push(body);
              },
            },
          }),
          () =>
            withTransactionDatabase(ctx.db, async (tx) => {
              if (change === "remove" && removal === "delete")
                await deleteExpensesWithPurchaseEffects(
                  tx,
                  [f.line.shortcode],
                  ctx.actor,
                );
              else if (change === "remove")
                await rejectPurchaseEventWhere(
                  tx,
                  "expense",
                  eq(expense.id, f.line.id),
                  ctx.actor,
                );
              else
                await updatePurchaseEventWhere(
                  tx,
                  "expense",
                  change,
                  eq(expense.id, f.line.id),
                );
              expect(messages).toEqual([]);
              if (rollback) throw new Error("Discard correction");
            }),
        );
      await expect(
        edit({ spendingCategoryId: f.category.id }, true),
      ).rejects.toThrow("Discard correction");
      expect(messages).toEqual([]);
      const fill = {
        version: 4,
        kind: "field_fill",
        entity: "expense",
        recordId: match.id,
        fields: ["spendingCategoryId"],
      };
      for (const change of [
        { spendingCategoryId: f.category.id },
        { spendingCategoryId: null },
        { spendingCategoryId: f.category.id },
        { future: true },
        { future: false },
        { economicRole: "reimbursement" },
        { economicRole: "vendor" },
      ] as const) {
        await edit(change);
        expect(messages).toContainEqual(fill);
        expect(messages).not.toContainEqual({ ...fill, recordId: other.id });
        messages.length = 0;
      }
      const detach = { productId: null, productQuantity: null };
      await expect(edit(detach, true)).rejects.toThrow("Discard correction");
      expect(messages).toEqual([]);
      await edit(detach);
      expect(messages).toContainEqual(fill);
      expect(messages).toContainEqual({ ...fill, recordId: other.id });
      messages.length = 0;
      await expect(edit("remove", true)).rejects.toThrow("Discard correction");
      expect(messages).toEqual([]);
      await edit("remove");
      expect(messages).toContainEqual({ ...fill, recordId: other.id });
      expect(messages).not.toContainEqual({ ...fill, recordId: f.line.id });
      expect(messages).not.toContainEqual(fill);
    },
  );

  it.each(["payment", "payment note", "line", "product", "seller", "brand"])(
    "publishes scoped spending work after a committed %s edit only",
    async (edit) => {
      const f = await fixture();
      const [brand] = await getDb(ctx.db)
        .select({ shortcode: vendorTable.shortcode })
        .from(vendorTable)
        .innerJoin(product, eq(product.brandId, vendorTable.id))
        .where(eq(product.id, f.good.entityId));
      if (!brand) throw new Error("Fixture brand missing");
      const sibling = await insertWithShortcode(ctx.db, "expense", {
        lineKind: "principal",
        name: "Fixture gift wrap",
        cost: 0n,
        date: "2026-09-01",
        costType: "materials",
        trade: "other",
        purchaseId: f.purchase.id,
      });
      const messages: { kind: string; entity?: string }[] = [];
      const write = (rollback: boolean) =>
        withCfEnv(
          fromPartial<Env>({
            BACKGROUND_QUEUE: {
              sendBatch: async (
                batch: Iterable<{ body: { kind: string } }>,
              ) => {
                for (const { body } of batch) messages.push(body);
              },
            },
          }),
          () =>
            withTransactionDatabase(ctx.db, async (tx) => {
              for (const name of ["First pass", "Finished line"]) {
                if (edit === "seller" || edit === "brand") {
                  await updateVendor(
                    tx,
                    parseShortcodeFor(
                      "vendor",
                      edit === "seller" ? f.vendor.shortcode : brand.shortcode,
                    ),
                    edit === "seller" ? { notes: name } : { name },
                    ctx.actor,
                  );
                  continue;
                }
                if (edit === "product") {
                  await updateProduct(
                    tx,
                    f.good.entityId,
                    { notes: name },
                    ctx.actor,
                  );
                  continue;
                }
                if (edit === "payment" || edit === "payment note") {
                  await updateFinancialTransaction(
                    tx,
                    f.charge.shortcode,
                    edit === "payment"
                      ? { rawDescription: name }
                      : { notes: name },
                    ctx.actor,
                  );
                  continue;
                }
                await updatePurchaseEventWhere(
                  tx,
                  "expense",
                  { name },
                  eq(expense.id, f.line.id),
                );
              }
              expect(messages).toEqual([]);
              if (rollback) throw new Error("Discard changes");
            }),
        );
      await expect(write(true)).rejects.toThrow("Discard changes");
      expect(messages).toEqual([]);
      await write(false);
      const singleLine = edit === "product" || edit === "brand";
      const linked = messages.filter(
        (message) => message.kind === "field_fill" && "fields" in message,
      );
      const expected = [
        ["expense", f.line.id, ["spendingCategoryId"]],
        ["purchase", f.purchase.id, ["spendingCategoryId"]],
      ];
      if (!singleLine)
        expected.push(["expense", sibling.id, ["spendingCategoryId"]]);
      if (edit === "brand")
        expected.push(["product", f.good.entityId, ["categoryId"]]);
      else if (edit !== "seller")
        expected.push([
          "vendor",
          f.vendor.id,
          ["spendingProfile", "defaultSpendingCategoryId"],
        ]);
      expect(linked).toHaveLength(expected.length);
      for (const [entity, recordId, fields] of expected)
        expect(linked).toContainEqual({
          version: 4,
          kind: "field_fill",
          entity,
          recordId,
          fields,
        });
    },
  );

  it("invalidates a pending review on origin changes and preserves imported categories", async () => {
    const f = await fixture();
    const readReview = async () => {
      const proposal = (await f.suggest("purchase", f.purchase.shortcode))
        .suggestions.spendingCategoryId;
      if (!proposal?.financeReview)
        throw new Error("Missing purchase category review");
      return financeCategoryApplyInput.parse({
        ...proposal.financeReview,
        spendingCategoryId: proposal.value,
      });
    };
    await updatePurchaseEventWhere(
      ctx.db,
      "purchase",
      { spendingCategoryId: f.explicit.id, spendingCategoryOrigin: "legacy" },
      eq(purchaseTable.id, f.purchase.id),
    );
    const previous = await readReview();
    await updatePurchaseEventWhere(
      ctx.db,
      "purchase",
      { spendingCategoryOrigin: "source" },
      eq(purchaseTable.id, f.purchase.id),
    );
    await expect(
      applyFinanceCategorySuggestion(f.context, previous),
    ).rejects.toThrow(/changed/);
    const current = await readReview();
    expect(f.decisionPort.mock.calls[1]?.[0].state).toBe(
      f.decisionPort.mock.calls[0]?.[0].state,
    );
    await expect(
      applyFinanceCategorySuggestion(f.context, current),
    ).rejects.toThrow(/imported category/);
    expect(await readReview()).toEqual(current);
  });

  it("adds only distinct current statement facts to the purchase and expense prompts", async () => {
    const f = await fixture();
    const read = async () =>
      Promise.all([
        loadFinanceSuggestionContext(ctx.db, "expense", f.line.shortcode),
        loadFinanceSuggestionContext(ctx.db, "purchase", f.purchase.shortcode),
      ]);
    const before = await read();
    await getDb(ctx.db)
      .insert(externalSource)
      .values({ slug: "monarch", label: "Monarch" })
      .onConflictDoNothing();
    const batch = await insertWithShortcode(ctx.db, "transactionImport", {
      source: "monarch",
      label: "Synthetic statement",
      fingerprint: "fixture-statement",
    });
    const id = parseEntityId("sourceTransactionRecord", crypto.randomUUID());
    await insertWithShortcode(ctx.db, "sourceTransactionRecord", {
      id,
      eventId: id,
      currentObservationId: id,
      source: "monarch",
      batchId: batch.id,
      identityScope: "monarch:fixture",
      identityKind: "provider",
      providerIdentity: "fixture-owner",
      accountId: f.account.id,
      accountDescriptor: "Synthetic wallet",
      statementDate: "2026-09-01",
      amount: 2999n,
      providerAmount: 2999n,
      rawDescription: " FIXTURE APPAREL CHECKOUT ",
      providerNotes: "Synthetic uniform order",
      sourceCategory: "Uniforms",
      providerStatus: "posted",
      factFingerprint: "fixture-head",
      acceptedTransactionId: f.charge.id,
    });
    for (const context of await read()) {
      expect(context.subject).toContain("Synthetic uniform order");
      expect(context.subject).toContain("Uniforms");
      expect(context.subject).not.toContain("FIXTURE APPAREL CHECKOUT");
      expect(context.subject).not.toContain(id);
    }
    const queue = captureBackgroundQueue();
    try {
      await withTransactionDatabase(ctx.db, async (tx) => {
        await getDb(tx)
          .update(sourceTransactionRecord)
          .set({
            disposition: "ignored",
            dispositionReason: "not_modeled",
            dispositionNote: "Synthetic ignored evidence",
          })
          .where(eq(sourceTransactionRecord.id, id));
        await logAuditEntry(tx, ctx.actor, {
          entityKind: "sourceTransactionRecord",
          entityId: id,
          action: "update",
          changes: { disposition: { from: "open", to: "ignored" } },
        });
        expect(queue.messages).not.toContainEqual(
          expect.objectContaining({ kind: "field_fill" }),
        );
      });
      expect(queue.messages).toContainEqual(
        expect.objectContaining({
          kind: "field_fill",
          entity: "expense",
          recordId: f.line.id,
          fields: ["spendingCategoryId"],
        }),
      );
    } finally {
      queue.restore();
    }
    expect((await read()).map((c) => c.subject)).toEqual(
      before.map((c) => c.subject),
    );
  });

  it("rechecks only prior spending answers for the edited vendor after commit", async () => {
    const f = await fixture();
    const other = await insertWithShortcode(ctx.db, "vendor", {
      name: "Unrelated shop",
    });
    const order = await insertWithShortcode(ctx.db, "purchase", {
      date: "2026-09-02",
      vendorId: other.id,
    });
    await insertWithShortcode(ctx.db, "expense", {
      name: "New line",
      purchaseId: f.purchase.id,
      date: "2026-09-01",
      cost: 200n,
      trade: "other",
      costType: "materials",
      lineKind: "principal",
    });
    for (const [entity, recordId] of [
      ["purchase", order.id],
      ["purchase", f.purchase.id],
      ["expense", f.line.id],
    ] as const)
      await runFieldFillJob(
        ctx.db,
        { entity, recordId, fields: ["spendingCategoryId"] },
        { produce: async () => ({ proposal: null, outcome: "none" }) },
      );
    const evidence = await loadVendorSuggestionContext(
      ctx.db,
      f.vendor.shortcode,
    );
    const edit = (db = ctx.db) =>
      applyFinanceCategorySuggestion(
        { ...f.context, db },
        financeCategoryApplyInput.parse({
          entity: "vendor",
          entityId: f.vendor.shortcode,
          fingerprint: evidence.fingerprint,
          defaultSpendingCategoryId: f.category.shortcode,
          spendingProfile: "food_retail",
        }),
      );
    const queue = captureBackgroundQueue();
    try {
      const jobs = () =>
        queue.messages.filter(
          (m) => m.version === 4 && m.kind === "taxonomy_refresh",
        );
      await expect(
        withTransactionDatabase(ctx.db, async (tx) => {
          await edit(tx);
          expect(jobs()).toHaveLength(0);
          throw new Error("Discard default");
        }),
      ).rejects.toThrow("Discard default");
      expect(jobs()).toHaveLength(0);
      await edit();
      expect(jobs()).toHaveLength(1);
      for (const job of jobs()) await executeBackgroundJobV4(ctx.db, job);
      const runs = await getDb(ctx.db)
        .select({ input: runTable.input })
        .from(runTable)
        .where(eq(runTable.cause, "evidence_changed"));
      expect(runs).toEqual([
        {
          input: {
            kind: "sweep",
            families: [
              {
                family: "field",
                scope: {
                  targets: [
                    {
                      entity: "expense",
                      fields: ["spendingCategoryId"],
                      filters: { ids: [f.line.shortcode] },
                    },
                    {
                      entity: "purchase",
                      fields: ["spendingCategoryId"],
                      filters: { ids: [f.purchase.shortcode] },
                    },
                  ],
                },
              },
            ],
          },
        },
      ]);
    } finally {
      queue.restore();
    }
  });

  it("isolates vendor default from its own inputs", async () => {
    const f = await fixture();
    const linkedSubject = async () =>
      (await loadFinanceSuggestionContext(ctx.db, "expense", f.line.shortcode))
        .subject;
    const beforeLine = await linkedSubject();
    const before = await loadVendorSuggestionContext(
      ctx.db,
      f.vendor.shortcode,
    );
    await getDb(ctx.db)
      .update(vendorTable)
      .set({
        defaultSpendingCategoryId: f.explicit.id,
        spendingProfile: "food_retail",
      })
      .where(eq(vendorTable.id, f.vendor.id));
    const after = await loadVendorSuggestionContext(ctx.db, f.vendor.shortcode);
    expect(after.fingerprint).not.toBe(before.fingerprint);
    expect(after.subject).toBe(before.subject);
    expect(await linkedSubject()).not.toBe(beforeLine);
    expect(after.basis).toEqual(before.basis);
  });

  it("uses persisted own-line evidence and refuses changed Product or cost before applying", async () => {
    const f = await fixture();
    const proposal = (await f.suggest()).suggestions.spendingCategoryId;
    expect(proposal?.value).toBe(f.category.shortcode);
    expect(proposal?.financeReview?.fingerprint).toMatch(/^[a-f0-9]{64}$/);
    const subject = f.decisionPort.mock.calls[0]![0].state;
    expect(subject).toContain("Fixture black crew shirt");
    expect(subject).toContain('"productQuantity":2');
    expect(subject).not.toContain("Unsaved misleading restaurant");
    const linkedEvidence = subject.split(
      "\nSaved linked evidence (mixed lines remain distinct; truncation means incomplete evidence):\n",
    )[1];
    if (!linkedEvidence) throw new Error("Missing linked finance evidence");
    const evidence = z
      .object({
        savedRecord: z.object({ name: z.string() }),
        lines: z.array(z.object({ name: z.string() })),
      })
      .parse(JSON.parse(linkedEvidence));
    // The saved record and descriptive basis may repeat its name. The linked
    // line collection must still contain exactly one copy of this Expense.
    expect(evidence.savedRecord).toEqual({ name: "Fixture crew shirt line" });
    expect(evidence.lines).toEqual([evidence.savedRecord]);
    expect(linkedEvidence).not.toContain(f.line.shortcode);
    const stored = async () =>
      (
        await getDb(ctx.db)
          .select()
          .from(expense)
          .where(eq(expense.id, f.line.id))
      )[0]?.spendingCategoryId;
    expect(await stored()).toBeNull();
    if (!proposal?.financeReview || !proposal.value)
      throw new Error("Missing reviewed proposal");
    const apply = () =>
      applyFinanceCategorySuggestion(
        f.context,
        financeCategoryApplyInput.parse({
          ...proposal.financeReview!,
          spendingCategoryId: proposal.value!,
        }),
      );
    await getDb(ctx.db)
      .update(product)
      .set({ name: "Fixture changed drill" })
      .where(eq(product.id, f.good.entityId));
    await expect(apply()).rejects.toThrow(/changed.*review again/i);
    expect(await stored()).toBeNull();
    await getDb(ctx.db)
      .update(product)
      .set({ name: "Fixture black crew shirt" })
      .where(eq(product.id, f.good.entityId));
    await updatePurchaseEventWhere(
      ctx.db,
      "expense",
      { cost: 2000n },
      eq(expense.id, f.line.id),
    );
    await expect(apply()).rejects.toThrow(/changed.*review again/i);
    expect(await stored()).toBeNull();
    const fresh = (await f.suggest()).suggestions.spendingCategoryId;
    if (!fresh?.financeReview || !fresh.value)
      throw new Error("Missing fresh proposal");
    await applyFinanceCategorySuggestion(
      f.context,
      financeCategoryApplyInput.parse({
        ...fresh.financeReview,
        spendingCategoryId: fresh.value,
      }),
    );
    expect(await stored()).toBe(f.category.id);

    // Vendor defaults use their own reviewed fingerprint and the same audited
    // writer; an intervening Vendor edit must invalidate the accepted review.
    const vendorEvidence = await loadVendorSuggestionContext(
      ctx.db,
      f.vendor.shortcode,
    );
    const vendorReview = financeCategoryApplyInput.parse({
      entity: "vendor",
      entityId: f.vendor.shortcode,
      fingerprint: vendorEvidence.fingerprint,
      defaultSpendingCategoryId: f.category.shortcode,
      spendingProfile: "food_retail",
    });
    const vendorDefaults = () =>
      getDb(ctx.db)
        .select({
          defaultSpendingCategoryId: vendorTable.defaultSpendingCategoryId,
          spendingProfile: vendorTable.spendingProfile,
        })
        .from(vendorTable)
        .where(eq(vendorTable.id, f.vendor.id))
        .limit(1)
        .then((rows) => rows[0]);
    const before = await vendorDefaults();
    await getDb(ctx.db)
      .update(vendorTable)
      .set({ notes: "Synthetic evidence changed after review" })
      .where(eq(vendorTable.id, f.vendor.id));
    await expect(
      applyFinanceCategorySuggestion(f.context, vendorReview),
    ).rejects.toThrow(/changed.*fresh suggestion/i);
    expect(await vendorDefaults()).toEqual(before);
    const freshVendor = await loadVendorSuggestionContext(
      ctx.db,
      f.vendor.shortcode,
    );
    await applyFinanceCategorySuggestion(f.context, {
      ...vendorReview,
      fingerprint: freshVendor.fingerprint,
    });
    expect(await vendorDefaults()).toEqual({
      defaultSpendingCategoryId: f.category.id,
      spendingProfile: "food_retail",
    });
  });
  it("keeps mixed roles distinct, excludes retired evidence, and scopes an Expense to its own line", async () => {
    const f = await fixture();
    await insertWithShortcode(ctx.db, "expense", {
      name: "Fixture shipment tax",
      cost: 200n,
      date: "2026-09-01",
      costType: "materials",
      purchaseId: f.purchase.id,
      lineKind: "tax",
    });
    await insertWithShortcode(ctx.db, "expense", {
      lineKind: "principal",
      name: "Fixture friend reimbursement",
      cost: -800n,
      date: "2026-09-01",
      costType: "materials",
      purchaseId: f.purchase.id,
      economicRole: "reimbursement",
    });
    await insertWithShortcode(ctx.db, "expense", {
      lineKind: "principal",
      name: "Fixture retired aggregate",
      cost: 2999n,
      date: "2026-09-01",
      costType: "materials",
      purchaseId: f.purchase.id,
      deletedAt: new Date(),
    });
    await f.suggest("purchase", f.purchase.shortcode);
    const mixed = f.decisionPort.mock.calls.at(-1)![0].state;
    expect(mixed).toContain("Fixture shipment tax");
    expect(mixed).toContain('"lineKind":"tax"');
    expect(mixed).toContain('"economicRole":"reimbursement"');
    expect(mixed).toContain('"cost":-8');
    expect(mixed).not.toContain("Fixture retired aggregate");
    await f.suggest("expense", f.line.shortcode);
    const ownLine = f.decisionPort.mock.calls.at(-1)![0].state;
    expect(ownLine).toContain("Fixture black crew shirt");
    expect(ownLine).not.toContain("Fixture shipment tax");
    expect(ownLine).not.toContain("Fixture friend reimbursement");
    await getDb(ctx.db)
      .update(product)
      .set({ deletedAt: new Date() })
      .where(eq(product.id, f.good.entityId));
    await f.suggest("purchase", f.purchase.shortcode);
    expect(f.decisionPort.mock.calls.at(-1)![0].state).not.toContain(
      "Fixture black crew shirt",
    );
  });

  it("revokes reviews for scalar, roster meaning, quantity and inherited-versus-explicit category drift", async () => {
    const f = await fixture();
    const apply = async (
      entity: "expense",
      entityId: string,
      change: () => Promise<void>,
    ) => {
      const proposed = (await f.suggest(entity, entityId)).suggestions
        .spendingCategoryId;
      if (!proposed?.financeReview)
        throw new Error("Missing reviewed proposal");
      await change();
      await expect(
        applyFinanceCategorySuggestion(
          f.context,
          financeCategoryApplyInput.parse({
            ...proposed.financeReview,
            spendingCategoryId: proposed.value,
          }),
        ),
      ).rejects.toThrow(/changed.*review again/i);
    };
    await apply("expense", f.line.shortcode, async () => {
      await updatePurchaseEventWhere(
        ctx.db,
        "expense",
        { name: "Fixture different line" },
        eq(expense.id, f.line.id),
      );
    });
    await apply("expense", f.line.shortcode, async () => {
      await getDb(ctx.db)
        .update(spendingCategory)
        .set({ name: "Fixture changed category meaning" })
        .where(eq(spendingCategory.id, f.category.id));
    });
    await apply("expense", f.line.shortcode, async () => {
      await getDb(ctx.db)
        .update(spendingCategory)
        .set({ groupOnly: true })
        .where(eq(spendingCategory.id, f.explicit.id));
    });
    await f.suggest();
    const criteria =
      f.decisionPort.mock.calls.at(-1)![0].questions.selection.criteria;
    expect(Object.values(criteria)).not.toContain("Fixture explicit");
    await getDb(ctx.db)
      .update(spendingCategory)
      .set({ groupOnly: false })
      .where(eq(spendingCategory.id, f.explicit.id));
    await apply("expense", f.line.shortcode, async () => {
      await updatePurchaseEventWhere(
        ctx.db,
        "expense",
        { productQuantity: 3 },
        eq(expense.id, f.line.id),
      );
    });
    await updatePurchaseEventWhere(
      ctx.db,
      "purchase",
      { spendingCategoryId: f.explicit.id },
      eq(purchaseTable.id, f.purchase.id),
    );
    await apply("expense", f.line.shortcode, async () => {
      await updatePurchaseEventWhere(
        ctx.db,
        "expense",
        { spendingCategoryId: f.explicit.id },
        eq(expense.id, f.line.id),
      );
    });
    expect(
      (
        await getDb(ctx.db)
          .select()
          .from(financialTransaction)
          .where(eq(financialTransaction.id, f.charge.id))
      )[0]?.spendingCategoryId,
    ).toBe(f.explicit.id);
    await expect(f.suggest("expense", f.charge.shortcode)).rejects.toThrow(
      /EXP|expense|shortcode|pattern/i,
    );
  });
});
