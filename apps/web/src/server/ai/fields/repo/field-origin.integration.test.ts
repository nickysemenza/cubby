import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { updatePurchaseEventWhere } from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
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
  purchase,
  spendingCategory,
  vendor,
} from "~/server/db/schema";
import { answer, decision } from "~/server/db/tables/field-provenance";
import { systemPrincipal } from "~/server/http/authenticate";
import { requireActor } from "~/server/http/request-context";
import { createOperationDispatch } from "~/server/operation-runtime/operation-dispatch.server";
import { createTestRequestContext } from "~/server/testing/request-context";

import {
  FIELD_RESEARCH_FEATURE,
  FIELD_RESEARCH_PROMPT_VERSION,
  fieldPredictionHash,
  fieldQuestionInput,
  fieldResearchHash,
} from "./field-answer";
import { describeFieldOrigin, readFieldGuess } from "./field-origin";
import { fieldPlan } from "./plan";
import { recordScopeKey } from "./provenance-keys";
import { readStoredRows } from "./stored-field";

describe("field-origin provenance and guess isolation", () => {
  const ctx = withTestDb();

  async function runOperation(operation: string, input: unknown) {
    const session = requireActor(
      createTestRequestContext(ctx.db, {
        auth: { userId: ctx.actor.userId },
      }),
    );
    const http = createOperationDispatch({
      authenticate: async () =>
        systemPrincipal(session, {
          channel: "cli",
          credential: "api-key",
        }),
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
    entity: "product" | "vendor" | "purchase" | "expense",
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
      predictionHash: await fieldPredictionHash(ctx.db, input),
      researchHash: await fieldResearchHash(input),
    };
  }

  it("rejects stale, benchmark, mismatched-feature, and finance-research answers even when newer", async () => {
    const db = getDb(ctx.db);
    const predicted = await insertFieldsFixture(ctx.db, "productCategory", {
      name: "Synthetic outerwear",
    });
    const benchmarkPick = await insertFieldsFixture(ctx.db, "productCategory", {
      name: "Synthetic benchmark category",
    });
    const subject = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic alpine jacket",
    });
    const recordKey = recordScopeKey("product", subject.id);

    // Insert a newer benchmark answer and a stale-hash answer with no valid current answer.
    await db.insert(answer).values([
      {
        inputHash: `benchmark:${crypto.randomUUID()}`,
        feature: "benchmark:field-suggestion",
        producer: "model",
        promptVersion: FIELD_SUGGESTION_FEATURE.promptVersion,
        output: {
          proposal: {
            value: benchmarkPick.id,
            label: benchmarkPick.name,
            confidence: 0.99,
            runnerUp: null,
          },
          outcome: "pick",
        },
        model: "synthetic-benchmark-model",
        field: "categoryId",
        recordKey,
        createdAt: new Date(Date.now() + 60_000),
      },
      {
        inputHash: `stale:${crypto.randomUUID()}`,
        feature: FIELD_SUGGESTION_FEATURE.feature,
        producer: "model",
        promptVersion: "2025-01-01.0",
        output: {
          proposal: {
            value: benchmarkPick.id,
            label: benchmarkPick.name,
            confidence: 0.95,
            runnerUp: null,
          },
          outcome: "pick",
        },
        model: "gemini-decision-2",
        field: "categoryId",
        recordKey,
        createdAt: new Date(Date.now() + 30_000),
      },
    ]);

    expect(
      await readFieldGuess(ctx.db, "product", subject.id, "categoryId"),
    ).toBeNull();
    expect(
      await describeFieldOrigin(ctx.db, "product", subject.id, "categoryId"),
    ).toMatchObject({ holder: "open", guess: null });

    // Even if a benchmark/non-model row collides with the current predictionHash, feature/promptVersion/producer guards reject it.
    const benchmarkSubject = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic benchmark collision jacket",
    });
    const { predictionHash: collidedHash } = await currentHashes(
      "product",
      benchmarkSubject.id,
      "categoryId",
    );
    await db.insert(answer).values({
      inputHash: collidedHash,
      feature: "benchmark:field-suggestion",
      producer: "model",
      promptVersion: FIELD_SUGGESTION_FEATURE.promptVersion,
      output: {
        proposal: {
          value: benchmarkPick.id,
          label: benchmarkPick.name,
          confidence: 0.99,
          runnerUp: null,
        },
        outcome: "pick",
      },
      model: "synthetic-benchmark-model",
      field: "categoryId",
      recordKey: recordScopeKey("product", benchmarkSubject.id),
    });
    expect(
      await readFieldGuess(
        ctx.db,
        "product",
        benchmarkSubject.id,
        "categoryId",
      ),
    ).toBeNull();

    // A valid current prediction wins over the newer benchmark and stale rows on the original subject.
    const { predictionHash } = await currentHashes(
      "product",
      subject.id,
      "categoryId",
    );
    await db.insert(answer).values({
      inputHash: predictionHash,
      feature: FIELD_SUGGESTION_FEATURE.feature,
      producer: "model",
      promptVersion: FIELD_SUGGESTION_FEATURE.promptVersion,
      output: {
        proposal: {
          value: predicted.id,
          label: predicted.name,
          confidence: 0.91,
          runnerUp: null,
        },
        outcome: "pick",
      },
      model: "gemini-decision-2",
      field: "categoryId",
      recordKey,
    });

    expect(
      await readFieldGuess(ctx.db, "product", subject.id, "categoryId"),
    ).toMatchObject({
      value: predicted.shortcode,
      model: "gemini-decision-2",
      confidence: 0.91,
    });
    expect(
      await describeFieldOrigin(ctx.db, "product", subject.id, "categoryId"),
    ).toMatchObject({
      holder: "open",
      guess: {
        value: predicted.shortcode,
        model: "gemini-decision-2",
        confidence: 0.91,
      },
    });

    // Finance review fields never accept flat-column research answers that ignore linked evidence or taxonomy.
    const spend = await insertFieldsFixture(ctx.db, "spendingCategory", {
      name: "Synthetic travel",
    });
    const merchant = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic rail line",
    });
    const order = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: merchant.id,
      date: "2026-09-01",
    });
    const line = await insertFieldsFixture(ctx.db, "expense", {
      lineKind: "principal",
      name: "Synthetic train ticket",
      cost: 1500n,
      date: "2026-09-01",
      costType: "materials",
      trade: "other",
      purchaseId: order.id,
    });
    const { researchHash } = await currentHashes(
      "expense",
      line.id,
      "spendingCategoryId",
    );
    await db.insert(answer).values({
      inputHash: researchHash,
      feature: FIELD_RESEARCH_FEATURE,
      producer: "model",
      promptVersion: FIELD_RESEARCH_PROMPT_VERSION,
      output: {
        proposal: {
          value: spend.id,
          label: spend.name,
          confidence: 0.94,
          runnerUp: null,
        },
        outcome: "research",
      },
      model: "synthetic-research",
      field: "spendingCategoryId",
      recordKey: recordScopeKey("expense", line.id),
    });
    expect(
      await readFieldGuess(ctx.db, "expense", line.id, "spendingCategoryId"),
    ).toBeNull();
    expect(
      await describeFieldOrigin(
        ctx.db,
        "expense",
        line.id,
        "spendingCategoryId",
      ),
    ).toMatchObject({ holder: "open", guess: null });
  });

  it("never leaks raw deleted UUIDs or soft-deleted targets in guess or runnerUp across consumers", async () => {
    const db = getDb(ctx.db);
    const subject = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic titanium mug",
    });
    const primaryBrand = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Primary Gear",
    });
    const runnerUpBrand = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic RunnerUp Gear",
    });

    const [outcome] = await runFieldFillJob(
      ctx.db,
      { entity: "product", recordId: subject.id, fields: ["brandId"] },
      {
        produce: async () => ({
          proposal: {
            value: primaryBrand.id,
            label: primaryBrand.name,
            confidence: 0.88,
            runnerUp: {
              value: runnerUpBrand.id,
              label: runnerUpBrand.name,
              confidence: 0.11,
            },
          },
          outcome: "pick",
        }),
      },
    );
    expect(outcome?.inputHash).toBeTruthy();

    expect(
      await readFieldGuess(ctx.db, "product", subject.id, "brandId"),
    ).toMatchObject({
      value: primaryBrand.shortcode,
      runnerUp: { value: runnerUpBrand.shortcode, confidence: 0.11 },
    });

    // Soft-deleting runnerUp drops only runnerUp while preserving the live primary guess.
    await db
      .update(vendor)
      .set({ deletedAt: new Date() })
      .where(eq(vendor.id, runnerUpBrand.id));

    expect(
      await readFieldGuess(ctx.db, "product", subject.id, "brandId"),
    ).toMatchObject({
      value: primaryBrand.shortcode,
      runnerUp: null,
    });
    expect(
      await describeFieldOrigin(ctx.db, "product", subject.id, "brandId"),
    ).toMatchObject({
      guess: { value: primaryBrand.shortcode, runnerUp: null },
    });

    // Hard-deleted / nonexistent runnerUp UUID drops runnerUp without leaking raw UUID.
    const missingUuid = crypto.randomUUID();
    const missingRunnerUpSubject = await insertFieldsFixture(
      ctx.db,
      "product",
      { name: "Synthetic camp pot" },
    );
    const { predictionHash: runnerUpHash } = await currentHashes(
      "product",
      missingRunnerUpSubject.id,
      "brandId",
    );
    await db.insert(answer).values({
      inputHash: runnerUpHash,
      feature: FIELD_SUGGESTION_FEATURE.feature,
      producer: "model",
      promptVersion: FIELD_SUGGESTION_FEATURE.promptVersion,
      output: {
        proposal: {
          value: primaryBrand.id,
          label: primaryBrand.name,
          confidence: 0.88,
          runnerUp: {
            value: missingUuid,
            label: "Missing",
            confidence: 0.1,
          },
        },
        outcome: "pick",
      },
      model: "typesafe/jev",
      field: "brandId",
      recordKey: recordScopeKey("product", missingRunnerUpSubject.id),
    });

    const guessWithMissingRunnerUp = await readFieldGuess(
      ctx.db,
      "product",
      missingRunnerUpSubject.id,
      "brandId",
    );
    expect(guessWithMissingRunnerUp).toMatchObject({
      value: primaryBrand.shortcode,
      runnerUp: null,
    });
    expect(JSON.stringify(guessWithMissingRunnerUp)).not.toContain(missingUuid);

    // Soft-deleting the primary target suppresses the entire guess across both consumers.
    await db
      .update(vendor)
      .set({ deletedAt: new Date() })
      .where(eq(vendor.id, primaryBrand.id));

    expect(
      await readFieldGuess(ctx.db, "product", subject.id, "brandId"),
    ).toBeNull();
    expect(
      await describeFieldOrigin(ctx.db, "product", subject.id, "brandId"),
    ).toMatchObject({ holder: "open", guess: null });

    const authorityGuess = await runOperation("fieldAuthority.guess", {
      entity: "product",
      id: subject.shortcode,
      field: "brandId",
    });
    expect(authorityGuess).toMatchObject({
      ok: true,
      data: { guess: null },
    });

    // Hard-deleted / nonexistent primary UUID never leaks as a raw UUID.
    const missingPrimarySubject = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic camp stove",
    });
    const { predictionHash: missingPrimaryHash } = await currentHashes(
      "product",
      missingPrimarySubject.id,
      "brandId",
    );
    await db.insert(answer).values({
      inputHash: missingPrimaryHash,
      feature: FIELD_SUGGESTION_FEATURE.feature,
      producer: "model",
      promptVersion: FIELD_SUGGESTION_FEATURE.promptVersion,
      output: {
        proposal: {
          value: missingUuid,
          label: "Deleted primary",
          confidence: 0.92,
          runnerUp: null,
        },
        outcome: "pick",
      },
      model: "typesafe/jev",
      field: "brandId",
      recordKey: recordScopeKey("product", missingPrimarySubject.id),
    });

    expect(
      await readFieldGuess(
        ctx.db,
        "product",
        missingPrimarySubject.id,
        "brandId",
      ),
    ).toBeNull();
    expect(
      await describeFieldOrigin(
        ctx.db,
        "product",
        missingPrimarySubject.id,
        "brandId",
      ),
    ).toMatchObject({ holder: "open", guess: null });

    // Non-UUID malformed reference value is rejected cleanly instead of throwing.
    const malformedSubject = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic camp lantern",
    });
    const { predictionHash: malformedHash } = await currentHashes(
      "product",
      malformedSubject.id,
      "brandId",
    );
    await db.insert(answer).values({
      inputHash: malformedHash,
      feature: FIELD_SUGGESTION_FEATURE.feature,
      producer: "model",
      promptVersion: FIELD_SUGGESTION_FEATURE.promptVersion,
      output: {
        proposal: {
          value: "not-a-uuid",
          label: null,
          confidence: 0.8,
          runnerUp: null,
        },
        outcome: "pick",
      },
      model: "typesafe/jev",
      field: "brandId",
      recordKey: recordScopeKey("product", malformedSubject.id),
    });

    expect(
      await readFieldGuess(ctx.db, "product", malformedSubject.id, "brandId"),
    ).toBeNull();

    // Soft-deleted subject record cleanly returns null without throwing.
    await db
      .update(product)
      .set({ deletedAt: new Date() })
      .where(eq(product.id, subject.id));
    expect(
      await readFieldGuess(ctx.db, "product", subject.id, "brandId"),
    ).toBeNull();
    expect(
      await describeFieldOrigin(ctx.db, "product", subject.id, "brandId"),
    ).toBeNull();
  });

  it("keeps overrides independent of predictions and prevents false keptAt or cubby attribution", async () => {
    const db = getDb(ctx.db);
    const predictedCategory = await insertFieldsFixture(
      ctx.db,
      "productCategory",
      { name: "Synthetic cookware" },
    );
    const otherCategory = await insertFieldsFixture(ctx.db, "productCategory", {
      name: "Synthetic utensils",
    });
    const subject = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic cast iron skillet",
    });

    const [filled] = await runFieldFillJob(
      ctx.db,
      { entity: "product", recordId: subject.id, fields: ["categoryId"] },
      {
        produce: async () => ({
          proposal: {
            value: predictedCategory.id,
            label: predictedCategory.name,
            confidence: 0.93,
            runnerUp: null,
          },
          outcome: "pick",
        }),
      },
    );
    expect(filled?.result).toBe("review");

    const baselineGuess = await readFieldGuess(
      ctx.db,
      "product",
      subject.id,
      "categoryId",
    );
    expect(baselineGuess).toMatchObject({
      value: predictedCategory.shortcode,
      confidence: 0.93,
    });

    // Setting a different direct override keeps the exact same prediction.
    await setFieldsFixture(ctx.db, "product", subject.id, {
      categoryId: otherCategory.id,
    });
    expect(
      await readFieldGuess(ctx.db, "product", subject.id, "categoryId"),
    ).toEqual(baselineGuess);

    // Setting a member override matching the prior review prediction must NOT set keptAt ("Set by Cubby · kept by you").
    await db
      .update(product)
      .set({ categoryId: predictedCategory.id })
      .where(eq(product.id, subject.id));
    await db.insert(decision).values({
      channel: "assignment",
      kind: "set",
      subject: recordScopeKey("product", subject.id),
      slot: "categoryId",
      field: "categoryId",
      value: predictedCategory.id,
      actorKind: "member",
      actorId: ctx.actor.userId,
      at: new Date(Date.now() + 10_000),
    });

    const matchedOrigin = await describeFieldOrigin(
      ctx.db,
      "product",
      subject.id,
      "categoryId",
    );
    expect(matchedOrigin).toMatchObject({
      holder: "person",
      keptAt: null,
      writer: { kind: "member" },
      guess: baselineGuess,
    });

    // On a non-independent review field, a direct stored value with no Decision and no Cubby write
    // reports holder: "person" (not "cubby") and never leaks an override-influenced guess.
    const brand = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Foundry",
    });
    const alternativeBrand = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Forge",
    });
    const unauthoredProduct = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic enamel pot",
    });
    await db
      .update(product)
      .set({ brandId: brand.id })
      .where(eq(product.id, unauthoredProduct.id));
    const { predictionHash: overrideBrandHash } = await currentHashes(
      "product",
      unauthoredProduct.id,
      "brandId",
    );
    await db.insert(answer).values({
      inputHash: overrideBrandHash,
      feature: FIELD_SUGGESTION_FEATURE.feature,
      producer: "model",
      promptVersion: FIELD_SUGGESTION_FEATURE.promptVersion,
      output: {
        proposal: {
          value: alternativeBrand.id,
          label: alternativeBrand.name,
          confidence: 0.9,
          runnerUp: null,
        },
        outcome: "pick",
      },
      model: "typesafe/jev",
      field: "brandId",
      recordKey: recordScopeKey("product", unauthoredProduct.id),
    });

    expect(
      await readFieldGuess(ctx.db, "product", unauthoredProduct.id, "brandId"),
    ).toBeNull();
    expect(
      await describeFieldOrigin(
        ctx.db,
        "product",
        unauthoredProduct.id,
        "brandId",
      ),
    ).toMatchObject({
      holder: "person",
      writer: null,
      keptAt: null,
      guess: null,
    });
  });

  it("suppresses undecided placeholder guesses and respects veto release", async () => {
    const db = getDb(ctx.db);
    const merchant = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Corner Market",
    });
    const { predictionHash: profileHash } = await currentHashes(
      "vendor",
      merchant.id,
      "spendingProfile",
    );
    await db.insert(answer).values({
      inputHash: profileHash,
      feature: FIELD_SUGGESTION_FEATURE.feature,
      producer: "model",
      promptVersion: FIELD_SUGGESTION_FEATURE.promptVersion,
      output: {
        proposal: {
          value: "unspecified",
          label: "Unspecified",
          confidence: 0.95,
          runnerUp: null,
        },
        outcome: "pick",
      },
      model: "gemini-decision-2",
      field: "spendingProfile",
      recordKey: recordScopeKey("vendor", merchant.id),
    });

    expect(
      await readFieldGuess(ctx.db, "vendor", merchant.id, "spendingProfile"),
    ).toBeNull();

    // Now test veto suppression and release on an independent expense category.
    const cat = await insertFieldsFixture(ctx.db, "spendingCategory", {
      name: "Synthetic dining",
    });
    const overrideCat = await insertFieldsFixture(ctx.db, "spendingCategory", {
      name: "Synthetic snacks",
    });
    const order = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: merchant.id,
      date: "2026-09-02",
    });
    const line = await insertFieldsFixture(ctx.db, "expense", {
      lineKind: "principal",
      name: "Synthetic noodle bowl",
      cost: 1800n,
      date: "2026-09-02",
      costType: "materials",
      trade: "other",
      purchaseId: order.id,
    });
    await runFieldFillJob(
      ctx.db,
      { entity: "expense", recordId: line.id, fields: ["spendingCategoryId"] },
      {
        produce: async () => ({
          proposal: {
            value: cat.id,
            label: cat.name,
            confidence: 0.92,
            runnerUp: null,
          },
          outcome: "pick",
        }),
      },
    );

    const beforeVeto = await readFieldGuess(
      ctx.db,
      "expense",
      line.id,
      "spendingCategoryId",
    );
    expect(beforeVeto).toMatchObject({ value: cat.shortcode });

    // Setting an override on the expense leaves the independent prediction intact.
    await updatePurchaseEventWhere(
      ctx.db,
      "expense",
      { spendingCategoryId: overrideCat.id },
      eq(expense.id, line.id),
    );
    expect(
      await readFieldGuess(ctx.db, "expense", line.id, "spendingCategoryId"),
    ).toEqual(beforeVeto);

    // Explicit veto hides the guess; releasing the veto slot restores it.
    const vetoSlot = `spendingCategoryId\u001f${cat.id}`;
    const subject = recordScopeKey("expense", line.id);
    const vetoAt = new Date();
    await db.insert(decision).values({
      channel: "veto",
      kind: "veto",
      subject,
      slot: vetoSlot,
      field: "spendingCategoryId",
      value: cat.id,
      actorKind: "member",
      actorId: ctx.actor.userId,
      at: vetoAt,
    });
    expect(
      await readFieldGuess(ctx.db, "expense", line.id, "spendingCategoryId"),
    ).toBeNull();

    await db.insert(decision).values({
      channel: "veto",
      kind: "release",
      subject,
      slot: vetoSlot,
      field: "spendingCategoryId",
      value: cat.id,
      actorKind: "member",
      actorId: ctx.actor.userId,
      at: new Date(vetoAt.getTime() + 1000),
    });
    expect(
      await readFieldGuess(ctx.db, "expense", line.id, "spendingCategoryId"),
    ).toEqual(beforeVeto);

    // Inspecting via fieldExplanation.explain keeps the independent prediction under the override without false keptAt.
    const expenseExplain = await runOperation("fieldExplanation.explain", {
      entityKind: "expense",
      entityId: line.shortcode,
      field: "spendingCategoryId",
      surface: "detail",
    });
    expect(expenseExplain).toMatchObject({
      ok: true,
      data: {
        origin: {
          holder: "person",
          keptAt: null,
          guess: { value: cat.shortcode },
        },
      },
    });
    // Renaming a spending category invalidates the prediction.
    await db
      .update(spendingCategory)
      .set({ name: "Synthetic renamed dining" })
      .where(eq(spendingCategory.id, cat.id));
    expect(
      await readFieldGuess(ctx.db, "expense", line.id, "spendingCategoryId"),
    ).toBeNull();
    // Ensure purchase override is also isolated from its own prediction.
    await runFieldFillJob(
      ctx.db,
      {
        entity: "purchase",
        recordId: order.id,
        fields: ["spendingCategoryId"],
      },
      {
        produce: async () => ({
          proposal: {
            value: cat.id,
            label: "Synthetic renamed dining",
            confidence: 0.9,
            runnerUp: null,
          },
          outcome: "pick",
        }),
      },
    );
    const purchaseGuess = await readFieldGuess(
      ctx.db,
      "purchase",
      order.id,
      "spendingCategoryId",
    );
    expect(purchaseGuess).toMatchObject({ value: cat.shortcode });
    await updatePurchaseEventWhere(
      ctx.db,
      "purchase",
      { spendingCategoryId: overrideCat.id },
      eq(purchase.id, order.id),
    );
    expect(
      await readFieldGuess(ctx.db, "purchase", order.id, "spendingCategoryId"),
    ).toEqual(purchaseGuess);
  });
});
