import {
  DECISION_MODEL,
  INCLUDED_DECISION_MODEL,
} from "@cubby/schemas/values/ai/models";
import { eq } from "drizzle-orm";
import { taxonomyId } from "tooling/test/product-category-fixtures";
import { expectStatementBudget } from "tooling/test/statement-budget";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it, vi } from "vite-plus/test";

import { loadFinanceSuggestionContext } from "~/domains/financial-transaction/server/repo/finance-suggestion-context";
import { updatePurchaseEventWhere } from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import { ensureRun } from "~/domains/run/server/repo/ensure-run";
import {
  insertFieldsFixture,
  setFieldsFixture,
} from "~/server/ai/fields/fields.fixtures";
import { runFieldFillJob } from "~/server/ai/fields/fill-job";
import { FIELD_SUGGESTION_FEATURE } from "~/server/ai/policy/features";
import { getDb } from "~/server/db/helpers/core";
import {
  expense,
  product,
  productCategory,
  purchase,
  run,
  vendor,
} from "~/server/db/schema";
import { answer, decision } from "~/server/db/tables/field-provenance";
import { entityKernelContextSchema } from "~/server/entity-kernel/adapter";
import { executeEntity } from "~/server/entity-kernel/execute";
import { systemPrincipal } from "~/server/http/authenticate";
import { requireActor } from "~/server/http/request-context";
import { createOperationDispatch } from "~/server/operation-runtime/operation-dispatch.server";
import { captureBackgroundQueue } from "~/server/testing/background-queue";
import { createTestRequestContext } from "~/server/testing/request-context";
import { executeBackgroundJobV4 } from "~/server/workflows/background-tasks/dispatch-v4";

import {
  FIELD_RESEARCH_FEATURE,
  FIELD_RESEARCH_PROMPT_VERSION,
  fieldAnswerHash,
  fieldPredictionHash,
  fieldPredictionModels,
  fieldQuestionInput,
  fieldResearchHash,
} from "./field-answer";
import { createRowClassificationGate } from "./field-classification";
import { settleFieldEdits } from "./field-decisions";
import { describeFieldOrigin, readFieldGuess } from "./field-origin";
import { fieldPlan, fieldsPlanOf } from "./plan";
import { recordScopeKey } from "./provenance-keys";
import { readStoredRows } from "./stored-field";

type FieldEntity = "product" | "vendor" | "purchase" | "expense";

interface ProposalSpec {
  value: string;
  label?: string | null;
  confidence?: number;
  runnerUp?: {
    value: string;
    label?: string | null;
    confidence?: number;
  } | null;
}

interface SeedAnswerOptions extends ProposalSpec {
  runId?: string;
  inputHash?: string;
  hashKind?: "prediction" | "research";
  feature?: string;
  promptVersion?: string;
  model?: string;
  outcome?: string;
  createdAt?: Date;
}

interface SeedDecisionOptions {
  channel: "assignment" | "veto";
  kind: "set" | "veto" | "release";
  slot?: string;
  value: string;
  at?: Date;
}

function pick(row: { id: string; name: string }, confidence = 0.9) {
  return { value: row.id, label: row.name, confidence };
}

function proposalOutput(spec: ProposalSpec, outcome = "pick") {
  return {
    proposal: {
      value: spec.value,
      label: spec.label ?? null,
      confidence: spec.confidence ?? 0.9,
      runnerUp: spec.runnerUp
        ? {
            value: spec.runnerUp.value,
            label: spec.runnerUp.label ?? null,
            confidence: spec.runnerUp.confidence ?? 0.1,
          }
        : null,
    },
    outcome,
  };
}

describe("field-origin provenance and guess isolation", () => {
  const ctx = withTestDb();

  const seedProduct = (name: string) =>
    insertFieldsFixture(ctx.db, "product", { name });
  const seedVendor = (name: string) =>
    insertFieldsFixture(ctx.db, "vendor", { name });
  const seedProductCategory = (name: string) =>
    insertFieldsFixture(ctx.db, "productCategory", { name });
  const seedSpendingCategory = (name: string) =>
    insertFieldsFixture(ctx.db, "spendingCategory", { name });

  async function seedExpenseFixture(
    vendorName: string,
    expenseName: string,
    date: string,
    cost = 1500n,
  ) {
    const merchant = await seedVendor(vendorName);
    const order = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: merchant.id,
      date,
    });
    const line = await insertFieldsFixture(ctx.db, "expense", {
      lineKind: "principal",
      name: expenseName,
      cost,
      date,
      costType: "materials",
      trade: "other",
      purchaseId: order.id,
    });
    return { merchant, order, line };
  }

  async function runOperation(operation: string, input: unknown) {
    const session = requireActor(
      createTestRequestContext(ctx.db, {
        auth: { userId: ctx.actor.userId },
      }),
    );
    const http = createOperationDispatch({
      authenticate: async () =>
        systemPrincipal(session, { channel: "cli", credential: "api-key" }),
    }).handleOperationRequest;
    const response = await http(
      new Request(`https://cubby.example/api/operations/${operation}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ operation, input }),
      }),
    );
    return response.json();
  }

  async function currentHashes(
    entity: FieldEntity,
    recordId: string,
    field: string,
  ) {
    const plan = fieldPlan(entity, field);
    if (!plan) throw new Error(`Missing plan for ${entity}.${field}`);
    const stored = (
      await readStoredRows(
        ctx.db,
        plan.entity,
        [recordId],
        [...plan.field.basis, field, "shortcode"],
      )
    ).get(recordId);
    if (!stored)
      throw new Error(`Missing stored row for ${entity}:${recordId}`);
    const input = await fieldQuestionInput(
      ctx.db,
      plan.entity,
      plan.field,
      recordId,
      stored,
    );
    return {
      input,
      predictionHash: await fieldPredictionHash(ctx.db, input),
      researchHash: await fieldResearchHash(input),
    };
  }

  function fieldTarget(entity: FieldEntity, recordId: string, field: string) {
    const recordKey = recordScopeKey(entity, recordId);
    return {
      guess: () => readFieldGuess(ctx.db, entity, recordId, field),
      origin: () => describeFieldOrigin(ctx.db, entity, recordId, field),
      async answer(options: SeedAnswerOptions) {
        const isResearch = options.hashKind === "research";
        const inputHash =
          options.inputHash ??
          (await currentHashes(entity, recordId, field))[
            isResearch ? "researchHash" : "predictionHash"
          ];
        await getDb(ctx.db)
          .insert(answer)
          .values({
            inputHash,
            feature:
              options.feature ??
              (isResearch
                ? FIELD_RESEARCH_FEATURE
                : FIELD_SUGGESTION_FEATURE.feature),
            producer: "model",
            promptVersion:
              options.promptVersion ??
              (isResearch
                ? FIELD_RESEARCH_PROMPT_VERSION
                : FIELD_SUGGESTION_FEATURE.promptVersion),
            output: proposalOutput(
              options,
              options.outcome ?? (isResearch ? "research" : "pick"),
            ),
            runId: options.runId,
            model: options.model ?? INCLUDED_DECISION_MODEL,
            field,
            recordKey,
            ...(options.createdAt ? { createdAt: options.createdAt } : {}),
          });
      },
      async runFill(spec: ProposalSpec) {
        const [outcome] = await runFieldFillJob(
          ctx.db,
          { entity, recordId, fields: [field] },
          { produce: async () => proposalOutput(spec) },
        );
        return outcome;
      },
      async decide(options: SeedDecisionOptions) {
        await getDb(ctx.db)
          .insert(decision)
          .values({
            channel: options.channel,
            kind: options.kind,
            subject: recordKey,
            slot: options.slot ?? field,
            field,
            value: options.value,
            actorKind: "member",
            actorId: ctx.actor.userId,
            ...(options.at ? { at: options.at } : {}),
          });
      },
    };
  }

  it("ignores newer benchmark, stale-version, and hash-colliding non-suggestion answers", async () => {
    const predicted = await seedProductCategory("Synthetic outerwear");
    const benchmarkPick = await seedProductCategory(
      "Synthetic benchmark category",
    );
    const subject = await seedProduct("Synthetic alpine jacket");
    const category = fieldTarget("product", subject.id, "categoryId");

    await category.answer({
      ...pick(benchmarkPick, 0.99),
      inputHash: `benchmark:${crypto.randomUUID()}`,
      feature: "benchmark:field-suggestion",
      model: "synthetic-benchmark-model",
      createdAt: new Date(Date.now() + 60_000),
    });
    await category.answer({
      ...pick(benchmarkPick, 0.95),
      inputHash: `stale:${crypto.randomUUID()}`,
      promptVersion: "2025-01-01.0",
      createdAt: new Date(Date.now() + 30_000),
    });

    expect(await category.guess()).toBeNull();
    expect(await category.origin()).toMatchObject({
      holder: "open",
      guess: null,
    });

    // A benchmark row colliding with the current predictionHash is still rejected by feature guards.
    const collisionProduct = await seedProduct(
      "Synthetic benchmark collision jacket",
    );
    const collisionCategory = fieldTarget(
      "product",
      collisionProduct.id,
      "categoryId",
    );
    await collisionCategory.answer({
      ...pick(benchmarkPick, 0.99),
      feature: "benchmark:field-suggestion",
      model: "synthetic-benchmark-model",
    });
    expect(await collisionCategory.guess()).toBeNull();
    expect(
      await collisionCategory.runFill(pick(predicted, 0.91)),
    ).toMatchObject({
      result: "skipped",
      inputHash: null,
      reason: "The stored answer does not match this field question",
    });

    const racingProduct = await seedProduct("Synthetic concurrent jacket");
    const racing = fieldTarget("product", racingProduct.id, "categoryId");
    const [outcome] = await runFieldFillJob(
      ctx.db,
      { entity: "product", recordId: racingProduct.id, fields: ["categoryId"] },
      {
        produce: async () => {
          await racing.answer({
            ...pick(benchmarkPick, 0.99),
            feature: "benchmark:field-suggestion",
          });
          return proposalOutput(pick(predicted, 0.91));
        },
      },
    );
    expect(outcome).toMatchObject({ result: "skipped", inputHash: null });
    expect(await racing.guess()).toBeNull();

    // A valid current prediction wins over newer benchmark and stale rows.
    const runId = await ensureRun(ctx.db, ctx.actor, { purpose: "ai_suggest" });
    const [owner] = await getDb(ctx.db)
      .select({ shortcode: run.shortcode })
      .from(run)
      .where(eq(run.id, runId));
    await category.answer({ ...pick(predicted, 0.91), runId });

    const expectedGuess = {
      run: owner!.shortcode,
      value: predicted.shortcode,
      model: INCLUDED_DECISION_MODEL,
      confidence: 0.91,
    };
    expect(await category.guess()).toMatchObject(expectedGuess);
    expect(await category.origin()).toMatchObject({
      holder: "open",
      guess: expectedGuess,
    });
    await getDb(ctx.db)
      .update(run)
      .set({ retiredAt: new Date() })
      .where(eq(run.id, runId));
    const retained = await category.guess();
    expect(retained?.value).toEqual(predicted.shortcode);
    expect(retained?.run).toBeUndefined();
  });

  it("rejects flat research answers on finance review fields without blocking fill-job predictions", async () => {
    const researched = await seedSpendingCategory("Synthetic travel");
    const predicted = await seedSpendingCategory("Synthetic transit");
    const { line } = await seedExpenseFixture(
      "Synthetic rail line",
      "Synthetic train ticket",
      "2026-09-01",
    );
    const category = fieldTarget("expense", line.id, "spendingCategoryId");
    const { predictionHash } = await currentHashes(
      "expense",
      line.id,
      "spendingCategoryId",
    );

    await category.answer({
      ...pick(researched, 0.94),
      hashKind: "research",
      model: "synthetic-research",
    });

    expect(await category.guess()).toBeNull();
    expect(await category.origin()).toMatchObject({
      holder: "open",
      guess: null,
    });

    const produce = vi.fn(async () => proposalOutput(pick(predicted, 0.91)));
    const [outcome] = await runFieldFillJob(
      ctx.db,
      {
        entity: "expense",
        recordId: line.id,
        fields: ["spendingCategoryId"],
      },
      { produce },
    );

    expect(produce).toHaveBeenCalledTimes(1);
    expect(outcome).toMatchObject({
      field: "spendingCategoryId",
      inputHash: predictionHash,
      result: "review",
    });
    expect(await category.guess()).toMatchObject({
      value: predicted.shortcode,
      confidence: 0.91,
    });
  });

  it("only short-circuits fill-job on research answers matching field-origin guards", async () => {
    const staleResearchBrand = await seedVendor("Synthetic Stale Brand");
    const predictedBrand = await seedVendor("Synthetic Fresh Brand");
    const validResearchBrand = await seedVendor("Synthetic Researched Brand");

    const staleProduct = await seedProduct("Synthetic camp kettle");
    const staleTarget = fieldTarget("product", staleProduct.id, "brandId");
    await staleTarget.answer({
      ...pick(staleResearchBrand, 0.94),
      hashKind: "research",
      promptVersion: "0",
      model: "synthetic-research",
    });
    expect(await staleTarget.guess()).toBeNull();

    const staleProduce = vi.fn(async () =>
      proposalOutput(pick(predictedBrand, 0.9)),
    );
    const [staleOutcome] = await runFieldFillJob(
      ctx.db,
      { entity: "product", recordId: staleProduct.id, fields: ["brandId"] },
      { produce: staleProduce },
    );
    expect(staleProduce).toHaveBeenCalledTimes(1);
    expect(staleOutcome?.result).toBe("review");
    expect(await staleTarget.guess()).toMatchObject({
      value: predictedBrand.shortcode,
    });

    const validProduct = await seedProduct("Synthetic camp skillet");
    const validTarget = fieldTarget("product", validProduct.id, "brandId");
    await validTarget.answer({
      ...pick(validResearchBrand, 0.94),
      hashKind: "research",
      model: "synthetic-research",
    });
    const validProduce = vi.fn(async () =>
      proposalOutput(pick(predictedBrand, 0.9)),
    );
    const [validOutcome] = await runFieldFillJob(
      ctx.db,
      { entity: "product", recordId: validProduct.id, fields: ["brandId"] },
      { produce: validProduce },
    );
    expect(validProduce).not.toHaveBeenCalled();
    expect(validOutcome?.result).toBe("review");
    expect(await validTarget.guess()).toMatchObject({
      value: validResearchBrand.shortcode,
    });
  });

  it("suppresses soft-deleted reference targets and subjects across consumers", async () => {
    const db = getDb(ctx.db);
    const subject = await seedProduct("Synthetic titanium mug");
    const primaryBrand = await seedVendor("Synthetic Primary Gear");
    const runnerUpBrand = await seedVendor("Synthetic RunnerUp Gear");
    const brand = fieldTarget("product", subject.id, "brandId");

    const outcome = await brand.runFill({
      ...pick(primaryBrand, 0.88),
      runnerUp: pick(runnerUpBrand, 0.11),
    });
    expect(outcome?.inputHash).toBeTruthy();
    expect(await brand.guess()).toMatchObject({
      value: primaryBrand.shortcode,
      runnerUp: { value: runnerUpBrand.shortcode, confidence: 0.11 },
    });

    // Soft-deleting runnerUp drops only runnerUp while preserving the live primary guess.
    await db
      .update(vendor)
      .set({ deletedAt: new Date() })
      .where(eq(vendor.id, runnerUpBrand.id));
    expect(await brand.guess()).toMatchObject({
      value: primaryBrand.shortcode,
      runnerUp: null,
    });
    expect(await brand.origin()).toMatchObject({
      guess: { value: primaryBrand.shortcode, runnerUp: null },
    });

    // Soft-deleting the primary target suppresses the entire guess across consumers.
    await db
      .update(vendor)
      .set({ deletedAt: new Date() })
      .where(eq(vendor.id, primaryBrand.id));
    expect(await brand.guess()).toBeNull();
    expect(await brand.origin()).toMatchObject({ holder: "open", guess: null });
    expect(
      await runOperation("fieldAuthority.guess", {
        entity: "product",
        id: subject.shortcode,
        field: "brandId",
      }),
    ).toMatchObject({ ok: true, data: { guess: null } });

    // Soft-deleted subject cleanly returns null without throwing.
    await db
      .update(product)
      .set({ deletedAt: new Date() })
      .where(eq(product.id, subject.id));
    expect(await brand.guess()).toBeNull();
    expect(await brand.origin()).toBeNull();
  });

  it("drops missing and malformed reference UUIDs without leaking raw ids", async () => {
    const primaryBrand = await seedVendor("Synthetic Camp Supply");
    const missingUuid = crypto.randomUUID();

    // Nonexistent runnerUp UUID drops runnerUp without leaking the raw UUID.
    const missingRunnerUp = fieldTarget(
      "product",
      (await seedProduct("Synthetic camp pot")).id,
      "brandId",
    );
    await missingRunnerUp.answer({
      ...pick(primaryBrand, 0.88),
      model: DECISION_MODEL,
      runnerUp: { value: missingUuid, label: "Missing", confidence: 0.1 },
    });
    const guessWithMissingRunnerUp = await missingRunnerUp.guess();
    expect(guessWithMissingRunnerUp).toMatchObject({
      value: primaryBrand.shortcode,
      runnerUp: null,
    });
    expect(JSON.stringify(guessWithMissingRunnerUp)).not.toContain(missingUuid);

    // Nonexistent primary UUID never leaks as a raw UUID.
    const missingPrimary = fieldTarget(
      "product",
      (await seedProduct("Synthetic camp stove")).id,
      "brandId",
    );
    await missingPrimary.answer({
      model: DECISION_MODEL,
      value: missingUuid,
      label: "Deleted primary",
      confidence: 0.92,
    });
    expect(await missingPrimary.guess()).toBeNull();
    expect(await missingPrimary.origin()).toMatchObject({
      holder: "open",
      guess: null,
    });

    // Non-UUID malformed reference value is rejected cleanly instead of throwing.
    const malformed = fieldTarget(
      "product",
      (await seedProduct("Synthetic camp lantern")).id,
      "brandId",
    );
    await malformed.answer({
      model: DECISION_MODEL,
      value: "not-a-uuid",
      confidence: 0.8,
    });
    expect(await malformed.guess()).toBeNull();
  });

  it("keeps independent category overrides separate from predictions without false keptAt", async () => {
    const predictedCategory = await seedProductCategory("Synthetic cookware");
    const otherCategory = await seedProductCategory("Synthetic utensils");
    const subject = await seedProduct("Synthetic cast iron skillet");
    const category = fieldTarget("product", subject.id, "categoryId");

    const filled = await category.runFill(pick(predictedCategory, 0.93));
    expect(filled?.result).toBe("review");

    const baselineGuess = await category.guess();
    expect(baselineGuess).toMatchObject({
      value: predictedCategory.shortcode,
      confidence: 0.93,
    });

    // Direct override to another value keeps the exact same prediction.
    await setFieldsFixture(ctx.db, "product", subject.id, {
      categoryId: otherCategory.id,
    });
    expect(await category.guess()).toEqual(baselineGuess);

    // Member override matching the prior review prediction must not set keptAt.
    await getDb(ctx.db)
      .update(product)
      .set({ categoryId: predictedCategory.id })
      .where(eq(product.id, subject.id));
    await category.decide({
      channel: "assignment",
      kind: "set",
      value: predictedCategory.id,
      at: new Date(Date.now() + 10_000),
    });

    expect(await category.origin()).toMatchObject({
      holder: "person",
      keptAt: null,
      writer: { kind: "member" },
      guess: baselineGuess,
    });
  });

  it("attributes unauthored non-independent review values to person and hides guesses", async () => {
    const brand = await seedVendor("Synthetic Foundry");
    const alternativeBrand = await seedVendor("Synthetic Forge");
    const subject = await seedProduct("Synthetic enamel pot");
    const target = fieldTarget("product", subject.id, "brandId");

    await getDb(ctx.db)
      .update(product)
      .set({ brandId: brand.id })
      .where(eq(product.id, subject.id));
    await target.answer({
      ...pick(alternativeBrand),
      model: DECISION_MODEL,
    });

    expect(await target.guess()).toBeNull();
    expect(await target.origin()).toMatchObject({
      holder: "person",
      writer: null,
      keptAt: null,
      guess: null,
    });
  });

  it("suppresses undecided placeholder guesses", async () => {
    const merchant = await seedVendor("Synthetic Corner Market");
    const profile = fieldTarget("vendor", merchant.id, "spendingProfile");

    const placeholder = {
      value: "unspecified",
      label: "Unspecified",
      confidence: 0.95,
    };
    await profile.answer(placeholder);
    expect(await profile.runFill(placeholder)).toMatchObject({
      result: "kept",
    });

    expect(await profile.guess()).toBeNull();
  });

  it("refreshes an expense guess on matching corrections without learning its own override", async () => {
    const first = await seedSpendingCategory("Synthetic groceries");
    const second = await seedSpendingCategory("Synthetic dining");
    const { merchant, line } = await seedExpenseFixture(
      "Synthetic shop",
      "Synthetic noodle bowl",
      "2026-09-02",
    );
    const target = fieldTarget("expense", line.id, "spendingCategoryId");
    const context = () =>
      loadFinanceSuggestionContext(ctx.db, "expense", line.shortcode);
    const sibling = async (category: typeof first.id) => {
      const purchase = await insertFieldsFixture(ctx.db, "purchase", {
        vendorId: merchant.id,
        date: "2026-09-01",
      });
      return insertFieldsFixture(ctx.db, "expense", {
        purchaseId: purchase.id,
        name: "Synthetic NOODLE-bowl",
        spendingCategoryId: category,
        date: "2026-09-01",
        cost: 1500n,
        costType: "materials",
        lineKind: "principal",
      });
    };
    await target.runFill(pick(second));
    const before = await context();
    await sibling(first.id);
    const after = await context();
    expect(after.subject).toContain(first.name);
    expect(after.fingerprint).not.toBe(before.fingerprint);
    expect(await target.guess()).toBeNull();
    await target.runFill(pick(first));
    await updatePurchaseEventWhere(
      ctx.db,
      "expense",
      { spendingCategoryId: second.id },
      eq(expense.id, line.id),
    );
    expect((await context()).subject).toBe(after.subject);
    expect(await target.guess()).toMatchObject({ value: first.shortcode });
    await sibling(second.id);
    const conflict = await context();
    expect(conflict.subject).toContain(first.name);
    expect(conflict.subject).toContain(second.name);
    expect(await target.guess()).toBeNull();
  });

  it("reuses an exact pre-refresh expense answer without exposing it after input drift", async () => {
    const cat = await seedSpendingCategory("Synthetic dining");
    const { line } = await seedExpenseFixture(
      "Synthetic cafe",
      "Synthetic tea",
      "2026-09-02",
    );
    const target = fieldTarget("expense", line.id, "spendingCategoryId");
    const { input, predictionHash } = await currentHashes(
      "expense",
      line.id,
      "spendingCategoryId",
    );
    const inputHash = await fieldPredictionHash(ctx.db, input, "withIcons");
    expect(inputHash).not.toBe(predictionHash);
    await target.answer({ ...pick(cat), inputHash });
    expect(await target.guess()).toMatchObject({
      value: cat.shortcode,
      suggestionId: inputHash,
    });
    await setFieldsFixture(ctx.db, "expense", line.id, {
      name: "Different product",
    });
    expect(await target.guess()).toBeNull();
  });

  it("preserves finance category predictions across overrides, veto release, explain, and invalidates on rename", async () => {
    const cat = await seedSpendingCategory("Synthetic dining");
    const overrideCat = await seedSpendingCategory("Synthetic snacks");
    const { order, line } = await seedExpenseFixture(
      "Synthetic Corner Bistro",
      "Synthetic noodle bowl",
      "2026-09-02",
      1800n,
    );
    const expenseCat = fieldTarget("expense", line.id, "spendingCategoryId");
    const purchaseCat = fieldTarget("purchase", order.id, "spendingCategoryId");

    await expenseCat.runFill(pick(cat, 0.92));
    const beforeVeto = await expenseCat.guess();
    expect(beforeVeto).toMatchObject({ value: cat.shortcode });

    // Expense override leaves the independent prediction intact.
    await updatePurchaseEventWhere(
      ctx.db,
      "expense",
      { spendingCategoryId: overrideCat.id },
      eq(expense.id, line.id),
    );
    expect(await expenseCat.guess()).toEqual(beforeVeto);

    // Explicit veto hides the guess; releasing the veto slot restores it.
    const vetoSlot = `spendingCategoryId\u001f${cat.id}`;
    const vetoAt = new Date();
    await expenseCat.decide({
      channel: "veto",
      kind: "veto",
      slot: vetoSlot,
      value: cat.id,
      at: vetoAt,
    });
    expect(await expenseCat.guess()).toBeNull();

    await expenseCat.decide({
      channel: "veto",
      kind: "release",
      slot: vetoSlot,
      value: cat.id,
      at: new Date(vetoAt.getTime() + 1000),
    });
    expect(await expenseCat.guess()).toEqual(beforeVeto);

    // fieldExplanation.explain exposes the independent prediction under the override without false keptAt.
    expect(
      await runOperation("fieldExplanation.explain", {
        entityKind: "expense",
        entityId: line.shortcode,
        field: "spendingCategoryId",
        surface: "detail",
      }),
    ).toMatchObject({
      ok: true,
      data: {
        origin: {
          holder: "person",
          keptAt: null,
          guess: { value: cat.shortcode },
        },
      },
    });

    const queue = captureBackgroundQueue();
    try {
      const context = entityKernelContextSchema.parse(
        createTestRequestContext(ctx.db, {
          auth: { userId: ctx.actor.userId },
        }),
      );
      const edit = (data: { emoji: string } | { name: string }) =>
        executeEntity(context, {
          action: "update",
          entity: "spendingCategory",
          id: cat.shortcode,
          data,
        });
      await edit({ emoji: "🥗" });
      expect(queue.messages).not.toContainEqual(
        expect.objectContaining({ kind: "taxonomy_refresh" }),
      );
      expect(await expenseCat.guess()).toEqual(beforeVeto);
      await edit({ name: "Synthetic renamed dining" });
      expect(queue.messages).toContainEqual(
        expect.objectContaining({
          kind: "taxonomy_refresh",
          catalogs: ["spendingCategory"],
        }),
      );
      // Follow the sweep through dispatch only. Never run provider jobs.
      for (const message of queue.messages) {
        if (
          message.version === 4 &&
          (message.kind === "taxonomy_refresh" || message.kind === "run_step")
        )
          await executeBackgroundJobV4(ctx.db, message);
      }
      expect(
        queue.messages.filter(
          (m) =>
            m.version === 4 &&
            m.kind === "field_fill" &&
            m.entity === "expense",
        ),
      ).toEqual([
        expect.objectContaining({
          recordId: line.id,
          fields: ["spendingCategoryId"],
        }),
      ]);
    } finally {
      queue.restore();
    }
    expect(await expenseCat.guess()).toBeNull();

    // Purchase override is also isolated from its own prediction.
    await purchaseCat.runFill({
      value: cat.id,
      label: "Synthetic renamed dining",
      confidence: 0.9,
    });
    const purchaseGuess = await purchaseCat.guess();
    expect(purchaseGuess).toMatchObject({ value: cat.shortcode });
    await updatePurchaseEventWhere(
      ctx.db,
      "purchase",
      { spendingCategoryId: overrideCat.id },
      eq(purchase.id, order.id),
    );
    expect(await purchaseCat.guess()).toEqual(purchaseGuess);
  });

  it("hides cached product.ingredientId guesses and skips fill after category ancestry leaves food", async () => {
    const db = getDb(ctx.db);
    const grainChild = await insertFieldsFixture(ctx.db, "productCategory", {
      name: "Synthetic grains",
      parentId: taxonomyId("food"),
      feature: null,
    });
    const rice = await insertFieldsFixture(ctx.db, "ingredient", {
      name: "Synthetic rice",
    });
    const item = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic grain bag",
      categoryId: grainChild.id,
    });
    const ingredient = fieldTarget("product", item.id, "ingredientId");

    // Eligible under inherited food feature: fill caches a review proposal and origin shows it.
    const initial = await ingredient.runFill(pick(rice, 0.94));
    expect(initial).toMatchObject({
      field: "ingredientId",
      result: "review",
      inputHash: expect.any(String),
    });
    expect(await ingredient.guess()).toMatchObject({
      value: rice.shortcode,
      confidence: 0.94,
    });
    expect(await ingredient.origin()).toMatchObject({
      holder: "open",
      guess: { value: rice.shortcode },
    });

    // Reparent the category under tools without changing product.categoryId.
    await db
      .update(productCategory)
      .set({ parentId: taxonomyId("tools") })
      .where(eq(productCategory.id, grainChild.id));

    expect(await ingredient.guess()).toBeNull();
    expect(await ingredient.origin()).toMatchObject({
      holder: "open",
      guess: null,
    });

    const produce = vi.fn(async () => proposalOutput(pick(rice, 0.94)));
    const [skipped] = await runFieldFillJob(
      ctx.db,
      { entity: "product", recordId: item.id, fields: ["ingredientId"] },
      { produce },
    );
    expect(produce).not.toHaveBeenCalled();
    expect(skipped).toMatchObject({
      field: "ingredientId",
      inputHash: null,
      result: "skipped",
    });

    // Existing member assignment provenance remains intact when category leaves food.
    await db
      .update(product)
      .set({ ingredientId: rice.id })
      .where(eq(product.id, item.id));
    await ingredient.decide({
      channel: "assignment",
      kind: "set",
      value: rice.id,
      at: new Date(Date.now() + 10_000),
    });
    expect(await ingredient.origin()).toMatchObject({
      holder: "person",
      writer: { kind: "member" },
      guess: null,
    });
  });

  it("hides cached product.growsPlantId guesses and skips fill after category feature leaves planting", async () => {
    const db = getDb(ctx.db);
    const plantingId = taxonomyId("planting");
    const basil = await insertFieldsFixture(ctx.db, "plant", {
      name: "Synthetic basil",
    });
    const packet = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic basil seeds",
      categoryId: plantingId,
    });
    const growsPlant = fieldTarget("product", packet.id, "growsPlantId");

    const initial = await growsPlant.runFill(pick(basil, 0.92));
    expect(initial).toMatchObject({
      field: "growsPlantId",
      result: "review",
      inputHash: expect.any(String),
    });
    expect(await growsPlant.guess()).toMatchObject({
      value: basil.shortcode,
      confidence: 0.92,
    });

    // Clear the category's feature without changing product.categoryId.
    await db
      .update(productCategory)
      .set({ feature: null })
      .where(eq(productCategory.id, plantingId));

    expect(await growsPlant.guess()).toBeNull();
    expect(await growsPlant.origin()).toMatchObject({
      holder: "open",
      guess: null,
    });

    const produce = vi.fn(async () => proposalOutput(pick(basil, 0.92)));
    const [skipped] = await runFieldFillJob(
      ctx.db,
      { entity: "product", recordId: packet.id, fields: ["growsPlantId"] },
      { produce },
    );
    expect(produce).not.toHaveBeenCalled();
    expect(skipped).toMatchObject({
      field: "growsPlantId",
      inputHash: null,
      result: "skipped",
    });
  });

  it("memoizes category classification reads across product fields in one fill job", async () => {
    const foodCat = await insertFieldsFixture(ctx.db, "productCategory", {
      name: "Synthetic produce",
      parentId: taxonomyId("food"),
      feature: null,
    });
    const rice = await insertFieldsFixture(ctx.db, "ingredient", {
      name: "Synthetic jasmine rice",
    });
    const item = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic food item",
      categoryId: foodCat.id,
    });

    // Checking both ingredientId and growsPlantId shares one shortcode + one feature read.
    const gate = createRowClassificationGate(ctx.db, "product", {
      categoryId: foodCat.id,
    });
    const decisions = await expectStatementBudget(
      async () => [
        await gate("ingredientId"),
        await gate("growsPlantId"),
        await gate("ingredientId"),
      ],
      { statements: 2, parameters: 2 },
    );
    expect(decisions).toEqual([true, false, true]);

    // In one fill job, food runs ingredientId and skips growsPlantId without calling produce for it.
    const produce = vi.fn(async () => proposalOutput(pick(rice, 0.95)));
    const outcomes = await runFieldFillJob(
      ctx.db,
      {
        entity: "product",
        recordId: item.id,
        fields: ["ingredientId", "growsPlantId"],
      },
      { produce },
    );
    expect(produce).toHaveBeenCalledTimes(1);
    expect(outcomes).toEqual([
      expect.objectContaining({
        field: "ingredientId",
        result: "review",
      }),
      expect.objectContaining({
        field: "growsPlantId",
        inputHash: null,
        result: "skipped",
      }),
    ]);

    // Unclassified product skips both fields without calling produce or querying category tables.
    const unclassified = await seedProduct("Synthetic mystery box");
    const unclassifiedProduce = vi.fn(async () =>
      proposalOutput(pick(rice, 0.95)),
    );
    const unclassifiedOutcomes = await runFieldFillJob(
      ctx.db,
      {
        entity: "product",
        recordId: unclassified.id,
        fields: ["ingredientId", "growsPlantId"],
      },
      { produce: unclassifiedProduce },
    );
    expect(unclassifiedProduce).not.toHaveBeenCalled();
    expect(unclassifiedOutcomes).toEqual([
      expect.objectContaining({
        field: "ingredientId",
        inputHash: null,
        result: "skipped",
      }),
      expect.objectContaining({
        field: "growsPlantId",
        inputHash: null,
        result: "skipped",
      }),
    ]);
  });

  it("re-asks saved none answers for bestGuess spending fields without re-asking purchase.spendingCategoryId", async () => {
    const dining = await seedSpendingCategory("Synthetic dining");
    const { merchant, order, line } = await seedExpenseFixture(
      "Synthetic corner shop",
      "Synthetic sundry item",
      "2026-09-02",
    );

    const seedNone = async (
      entity: FieldEntity,
      recordId: string,
      field: string,
      inputHash: string,
    ) => {
      await getDb(ctx.db)
        .insert(answer)
        .values({
          inputHash,
          feature: FIELD_SUGGESTION_FEATURE.feature,
          producer: "model",
          promptVersion: FIELD_SUGGESTION_FEATURE.promptVersion,
          output: { proposal: null, outcome: "none" },
          model: INCLUDED_DECISION_MODEL,
          field,
          recordKey: recordScopeKey(entity, recordId),
        });
    };

    const legacySemanticHash = async (
      entity: FieldEntity,
      recordId: string,
      field: string,
    ) => {
      const { input } = await currentHashes(entity, recordId, field);
      const savedContext = input.savedContext;
      if (!savedContext || !("categories" in savedContext))
        throw new Error(`Expected finance context for ${entity}.${field}`);
      return fieldAnswerHash(
        FIELD_SUGGESTION_FEATURE.feature,
        FIELD_SUGGESTION_FEATURE.promptVersion,
        {
          entity,
          field,
          recordId,
          models: fieldPredictionModels,
          subject: savedContext.subject,
          categories: savedContext.categories.map(
            ({ emoji: _emoji, ...rest }) => rest,
          ),
        },
      );
    };

    // Seed both legacy semantic and legacy withIcons "none" rows for expense.
    const { input: expenseInput } = await currentHashes(
      "expense",
      line.id,
      "spendingCategoryId",
    );
    await seedNone(
      "expense",
      line.id,
      "spendingCategoryId",
      await legacySemanticHash("expense", line.id, "spendingCategoryId"),
    );
    await seedNone(
      "expense",
      line.id,
      "spendingCategoryId",
      await fieldPredictionHash(ctx.db, expenseInput, "withIcons"),
    );
    await seedNone(
      "vendor",
      merchant.id,
      "defaultSpendingCategoryId",
      await legacySemanticHash(
        "vendor",
        merchant.id,
        "defaultSpendingCategoryId",
      ),
    );
    await seedNone(
      "purchase",
      order.id,
      "spendingCategoryId",
      await legacySemanticHash("purchase", order.id, "spendingCategoryId"),
    );

    const produceGuess = vi.fn(async () => ({
      proposal: {
        value: dining.id,
        label: dining.name,
        confidence: 0.25,
        runnerUp: null,
      },
      outcome: "guess",
    }));

    const [expenseOutcome] = await runFieldFillJob(
      ctx.db,
      { entity: "expense", recordId: line.id, fields: ["spendingCategoryId"] },
      { produce: produceGuess },
    );
    const [vendorOutcome] = await runFieldFillJob(
      ctx.db,
      {
        entity: "vendor",
        recordId: merchant.id,
        fields: ["defaultSpendingCategoryId"],
      },
      { produce: produceGuess },
    );
    const [purchaseOutcome] = await runFieldFillJob(
      ctx.db,
      {
        entity: "purchase",
        recordId: order.id,
        fields: ["spendingCategoryId"],
      },
      { produce: produceGuess },
    );

    // Expense and vendor were re-asked; purchase reused its saved none answer.
    expect(produceGuess).toHaveBeenCalledTimes(2);
    expect(expenseOutcome).toMatchObject({
      field: "spendingCategoryId",
      result: "kept",
    });
    expect(vendorOutcome).toMatchObject({
      field: "defaultSpendingCategoryId",
      result: "kept",
    });
    expect(purchaseOutcome).toMatchObject({
      field: "spendingCategoryId",
      result: "kept",
    });

    // Neither opted-in record column was written automatically.
    const [savedExpense] = await getDb(ctx.db)
      .select({ spendingCategoryId: expense.spendingCategoryId })
      .from(expense)
      .where(eq(expense.id, line.id));
    expect(savedExpense?.spendingCategoryId).toBeNull();
    const [savedVendor] = await getDb(ctx.db)
      .select({ defaultSpendingCategoryId: vendor.defaultSpendingCategoryId })
      .from(vendor)
      .where(eq(vendor.id, merchant.id));
    expect(savedVendor?.defaultSpendingCategoryId).toBeNull();

    expect(
      await readFieldGuess(ctx.db, "expense", line.id, "spendingCategoryId"),
    ).toMatchObject({
      value: dining.shortcode,
      confidence: 0.25,
    });
  });

  it("keeps vetoed reference values ruled out after the vetoed or proposed record merges", async () => {
    const absorbed = await seedSpendingCategory("Synthetic cafe");
    const survivor = await seedSpendingCategory("Synthetic dining");
    const other = await seedSpendingCategory("Synthetic groceries");
    const { line: vetoedAbsorbedLine } = await seedExpenseFixture(
      "Synthetic Corner Cafe",
      "Synthetic espresso",
      "2026-09-03",
      650n,
    );
    const { line: vetoedSurvivorLine } = await seedExpenseFixture(
      "Synthetic Corner Deli",
      "Synthetic sandwich",
      "2026-09-03",
      1250n,
    );
    const { line: unvetoedLine } = await seedExpenseFixture(
      "Synthetic Market",
      "Synthetic apples",
      "2026-09-03",
      800n,
    );

    const absorbedTarget = fieldTarget(
      "expense",
      vetoedAbsorbedLine.id,
      "spendingCategoryId",
    );
    const survivorTarget = fieldTarget(
      "expense",
      vetoedSurvivorLine.id,
      "spendingCategoryId",
    );
    const unvetoedTarget = fieldTarget(
      "expense",
      unvetoedLine.id,
      "spendingCategoryId",
    );

    await absorbedTarget.decide({
      channel: "veto",
      kind: "veto",
      slot: `spendingCategoryId\u001f${absorbed.id}`,
      value: absorbed.id,
    });
    await survivorTarget.decide({
      channel: "veto",
      kind: "veto",
      slot: `spendingCategoryId\u001f${survivor.id}`,
      value: survivor.id,
    });

    const context = entityKernelContextSchema.parse(
      createTestRequestContext(ctx.db, {
        auth: { userId: ctx.actor.userId },
      }),
    );
    await executeEntity(context, {
      action: "merge",
      entity: "spendingCategory",
      data: {
        keepId: survivor.shortcode,
        mergeIds: [absorbed.shortcode],
      },
    });

    // Vetoed record merged into survivor -> proposing survivor must stay ruled out.
    expect(await absorbedTarget.runFill(pick(survivor, 0.95))).toMatchObject({
      field: "spendingCategoryId",
      result: "kept",
      reason: "A person ruled this value out",
    });
    expect(await absorbedTarget.guess()).toBeNull();

    // Survivor was vetoed -> proposing merged-away record must stay ruled out too.
    expect(await survivorTarget.runFill(pick(absorbed, 0.95))).toMatchObject({
      field: "spendingCategoryId",
      result: "kept",
      reason: "A person ruled this value out",
    });

    // Unvetoed category still proceeds normally.
    expect(await unvetoedTarget.runFill(pick(other, 0.95))).toMatchObject({
      field: "spendingCategoryId",
      result: "review",
    });
  });

  it("records agentId as Decision.actorId and uses brand name on duplicate product collision", async () => {
    const brand = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Brand Co",
    });
    const existingProduct = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic Widget",
      brandId: brand.id,
    });
    const otherProduct = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic Widget",
    });
    const agentProduct = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic Agent Product",
      brandId: brand.id,
    });

    const plan = fieldsPlanOf("product");
    await settleFieldEdits(
      ctx.db,
      { ...ctx.actor, agentId: "agent-synthetic-42" },
      plan,
      agentProduct.id,
      { brandId: { from: null, to: brand.id } },
      "update",
      { enqueueFill: false },
    );

    const recorded = await getDb(ctx.db)
      .select({
        actorKind: decision.actorKind,
        actorId: decision.actorId,
      })
      .from(decision)
      .where(eq(decision.subject, recordScopeKey("product", agentProduct.id)));
    expect(recorded).toContainEqual({
      actorKind: "agent",
      actorId: "agent-synthetic-42",
    });
    expect(
      recorded.some(
        (row) => row.actorKind === "agent" && row.actorId === ctx.actor.userId,
      ),
    ).toBe(false);

    await expect(
      settleFieldEdits(
        ctx.db,
        ctx.actor,
        plan,
        otherProduct.id,
        { brandId: { from: null, to: brand.id } },
        "update",
        { enqueueFill: false },
      ),
    ).rejects.toThrow(
      `A product named “Synthetic Widget” by “Synthetic Brand Co” already exists: ${existingProduct.shortcode}.`,
    );
  });
});
