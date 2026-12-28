import {
  supportedChatModelSchema,
  CHAT_CLASSIFIER_MODEL,
  INCLUDED_DECISION_MODEL,
} from "@cubby/schemas/values/ai/models";
import { eq, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it, vi } from "vite-plus/test";

import { createUploadedImageRecord } from "~/domains/image/server/repo/image";
import { updateProductCategory } from "~/domains/product-category/server/repo/product-category";
import { updateProduct } from "~/domains/product/server/repo/crud";
import { garmentDecisionFields } from "~/domains/product/server/repo/garment-evidence";
import { ensureRun } from "~/domains/run/server/repo/ensure-run";
import { runFieldAnswerCount } from "~/domains/run/server/repo/run-field-answers";
import type { DecisionPort } from "~/server/ai/decision-model";
import { preparingAiInputs, withAiInputs } from "~/server/ai/evaluation-inputs";
import { GatewayProviderStopError } from "~/server/ai/gateway-egress-client";
import { SELECTION_OVERFLOW_FEATURE } from "~/server/ai/policy/features";
import * as runFeature from "~/server/ai/run-feature";
import { getProductClassificationEvidence } from "~/server/db/computed/product-classification-evidence";
import { getDb, withTransactionDatabase } from "~/server/db/helpers/core";
import {
  aiAnalysis,
  auditLog,
  image,
  product,
  productCategory,
  run as runTable,
  vendor,
} from "~/server/db/schema";
import { answer, decision } from "~/server/db/tables/field-provenance";
import { entityKernelContextSchema } from "~/server/entity-kernel/adapter";
import { executeEntity } from "~/server/entity-kernel/execute";
import { encodeAuditCursor } from "~/server/generic/audit-log/repo/audit-log";
import { systemPrincipal } from "~/server/http/authenticate";
import { requireActor } from "~/server/http/request-context";
import { createOperationDispatch } from "~/server/operation-runtime/operation-dispatch.server";
import { captureBackgroundQueue } from "~/server/testing/background-queue";
import { insertEntityAttachments } from "~/server/testing/repo.fixtures";
import { createTestRequestContext } from "~/server/testing/request-context";
import { executeBackgroundJobV4 } from "~/server/workflows/background-tasks/dispatch-v4";

import { insertFieldsFixture, setFieldsFixture } from "./fields.fixtures";
import { runFieldFillJob } from "./fill-job";
import { prepareSavedFields } from "./prepare";
import { prepareFieldQuestions } from "./produce";
import { assignmentsInForce, settleFieldEdits } from "./repo/field-decisions";
import { describeFieldOrigin, readFieldGuess } from "./repo/field-origin";
import { fieldsPlanOf } from "./repo/plan";
import { fieldPrecedents, renderFieldPrecedents } from "./repo/precedents";
import { FIELDS_SCOPE, recordScopeKey } from "./repo/provenance-keys";
import { readResearchBasis } from "./research-record";
import { suggestFields } from "./suggest";

describe("Product field review and correction", () => {
  const ctx = withTestDb();

  async function fixture() {
    const show = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic Field Jacket",
    });
    const original = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Field Gear",
    });
    const guessed = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Trail Gear",
    });
    return { show, original, guessed };
  }

  async function seedCubbyBrand(
    rowId: string,
    from: string | null,
    to: string,
    revision?: string,
  ) {
    const [receipt] = await getDb(ctx.db)
      .insert(auditLog)
      .values({
        entityKind: "product",
        entityId: rowId,
        action: "update",
        userId: ctx.actor.userId,
        channel: "system",
        createdAt: sql`clock_timestamp()`,
        changes: { brandId: { from, to } },
        provenance: {
          scope: { kind: FIELDS_SCOPE, key: recordScopeKey("product", rowId) },
          version: revision ? 8 : 7,
          inputs: revision ? [{ kind: "field_write_revision", revision }] : [],
        },
      })
      .returning();
    return encodeAuditCursor(receipt!);
  }

  async function request(operation: string, input: unknown) {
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

  const undo = (id: string, suggestionId: string) =>
    request("fieldAuthority.apply", {
      entity: "product",
      id,
      field: "brandId",
      action: "clear",
      suggestionId,
    });

  it("fills apparel from corroborated item photos and respects corrections and explicit None", async () => {
    const db = getDb(ctx.db);
    const [apparel] = await db
      .select({ id: productCategory.id })
      .from(productCategory)
      .where(eq(productCategory.feature, "apparel"));
    if (!apparel) throw new Error("Missing synthetic Apparel category");
    const category = await insertFieldsFixture(ctx.db, "productCategory", {
      name: "Synthetic photo apparel",
      parentId: apparel.id,
    });
    const createFixture = (name: string, isApparel: boolean) =>
      insertFieldsFixture(ctx.db, "product", {
        name,
        categoryId: isApparel ? category.id : null,
        color: "Synthetic Midnight",
      });
    const subject = await createFixture("Synthetic striped pullover", true);
    const cleared = await createFixture("Synthetic porch pullover", true);
    const unrelated = await createFixture("Synthetic gear sleeve", false);
    for (const [view, hashDigit] of [
      ["front", "1"],
      ["back", "2"],
    ] as const) {
      const photo = await createUploadedImageRecord(ctx.db, {
        key: `tests/synthetic-garment-${view}.jpg`,
        filename: `${view}.jpg`,
        contentType: "image/jpeg",
        size: 64,
      });
      const sha256 = hashDigit.repeat(64);
      await db.update(image).set({ sha256 }).where(eq(image.id, photo.id));
      await insertEntityAttachments(
        ctx.db,
        [subject, cleared, unrelated].map(({ id }) => ({
          entityId: id,
          imageId: photo.id,
          purpose: "item",
          sortOrder: view === "front" ? 0 : 1,
        })),
      );
      await db.insert(aiAnalysis).values({
        entityKind: "image",
        entityId: photo.id,
        feature: "image-description",
        model: "synthetic",
        promptVersion: "4",
        inputFingerprint: JSON.stringify({ sourceContentHash: sha256 }),
        result: {
          description: "Synthetic black and white striped sweater",
          cutoutEligibility: "eligible",
          claims: [],
          garment: {
            view,
            type: "Sweater",
            primary: "Black",
            secondary: "White",
            colorUncertain: false,
          },
        },
      });
    }
    const propose = vi.fn(() => {
      throw new Error("Saved garment evidence requires no extra model call");
    });
    const fill = (recordId: string) =>
      runFieldFillJob(
        ctx.db,
        { entity: "product", recordId, fields: [...garmentDecisionFields] },
        { produce: propose },
      );
    const read = async (id: typeof subject.id) => {
      const [row] = await db
        .select({
          color: product.color,
          colorFamily: product.colorFamily,
          secondaryColorFamily: product.secondaryColorFamily,
          garmentType: product.garmentType,
        })
        .from(product)
        .where(eq(product.id, id));
      return row;
    };

    await updateProduct(ctx.db, cleared.id, { colorFamily: null }, ctx.actor);
    await fill(subject.id);
    await fill(cleared.id);
    await fill(unrelated.id);
    expect(await read(subject.id)).toEqual({
      color: "Synthetic Midnight",
      colorFamily: "Black",
      secondaryColorFamily: "White",
      garmentType: "Sweater",
    });
    expect(await read(cleared.id)).toMatchObject({
      colorFamily: null,
      secondaryColorFamily: null,
      garmentType: "Sweater",
    });
    expect(await read(unrelated.id)).toMatchObject({
      colorFamily: null,
      secondaryColorFamily: null,
      garmentType: null,
    });
    await updateProduct(
      ctx.db,
      subject.id,
      { colorFamily: "Navy", secondaryColorFamily: null },
      ctx.actor,
    );
    await fill(subject.id);
    expect(await read(subject.id)).toMatchObject({
      colorFamily: "Navy",
      secondaryColorFamily: null,
    });
    expect(propose).not.toHaveBeenCalled();
  });

  it("treats category clears, including old held blanks, as resets without releasing other blanks", async () => {
    const { show, original } = await fixture();
    const subject = recordScopeKey("product", show.id);
    const db = getDb(ctx.db);
    await db.insert(decision).values(
      ["categoryId", "brandId"].map((field) => ({
        channel: "assignment" as const,
        kind: "none" as const,
        subject,
        field,
        slot: field,
        actorKind: "member" as const,
        actorId: ctx.actor.userId,
      })),
    );
    const held = await assignmentsInForce(ctx.db, "product", show.id, [
      "categoryId",
      "brandId",
    ]);
    expect([...held.keys()]).toEqual(["brandId"]);
    expect(
      await describeFieldOrigin(ctx.db, "product", show.id, "categoryId"),
    ).toMatchObject({ holder: "open", released: true });
    await settleFieldEdits(
      ctx.db,
      ctx.actor,
      fieldsPlanOf("product"),
      show.id,
      { categoryId: { from: original.id, to: null } },
    );
    const rows = await db
      .select()
      .from(decision)
      .where(eq(decision.subject, subject));
    expect(
      rows.filter((row) => row.kind === "release").map((row) => row.field),
    ).toEqual(["categoryId"]);
  });

  it("records a correction as an assignment without vetoing the previous value", async () => {
    const row = await insertFieldsFixture(ctx.db, "productCategory", {
      name: "Synthetic trail gear",
    });
    await settleFieldEdits(
      ctx.db,
      ctx.actor,
      fieldsPlanOf("productCategory"),
      row.id,
      { emoji: { from: "🥾", to: "🎒" } },
    );
    const rows = await getDb(ctx.db)
      .select()
      .from(decision)
      .where(eq(decision.subject, recordScopeKey("productCategory", row.id)));
    expect(rows.map((row) => [row.channel, row.kind, row.value])).toEqual([
      ["assignment", "set", "🎒"],
    ]);
  });

  it("uses the same labeled sibling evidence in the picker and fill job without echoing the subject", async () => {
    const { original, guessed } = await fixture();
    const category = await insertFieldsFixture(ctx.db, "productCategory", {
      name: "Synthetic outerwear",
    });
    await insertFieldsFixture(ctx.db, "product", {
      name: "Other brand",
      brandId: guessed.id,
      categoryId: category.id,
    });
    await insertFieldsFixture(ctx.db, "product", {
      name: "Sibling",
      brandId: original.id,
      categoryId: category.id,
    });
    const subject = await insertFieldsFixture(ctx.db, "product", {
      name: "Subject",
      brandId: original.id,
    });
    const text = await fieldPrecedents(
      ctx.db,
      "product",
      "categoryId",
      subject.id,
    );
    expect(text).toBe("- Sibling -> Synthetic outerwear");
    let calls = 0;
    await runFieldFillJob(
      ctx.db,
      { entity: "product", recordId: subject.id, fields: ["categoryId"] },
      {
        produce: async (input) => {
          calls++;
          expect(
            await renderFieldPrecedents(
              ctx.db,
              "productCategory",
              input.precedents,
            ),
          ).toBe(text);
          return { proposal: null, outcome: "synthetic" };
        },
      },
    );
    expect(calls).toBe(1);
  });

  it.each([
    "before delivery",
    "during production",
    "during funding refusal",
    "after completion",
  ])("respects the sweep owner %s", async (timing) => {
    const { show } = await fixture();
    const runId = await ensureRun(ctx.db, ctx.actor, { purpose: "ai_suggest" });
    const stop = async (completed = false) => {
      await getDb(ctx.db)
        .update(runTable)
        .set(
          completed
            ? { status: "completed" }
            : { status: "cancelled", failureCode: "user_cancelled" },
        )
        .where(eq(runTable.id, runId));
    };
    if (timing === "before delivery") await stop();
    if (timing === "after completion") await stop(true);
    const enqueue = vi.fn(async () => true);
    const produce = vi.fn(async () => {
      if (timing === "during production" || timing === "during funding refusal")
        await stop();
      if (timing === "during funding refusal")
        throw new GatewayProviderStopError("funding", 402, "Exhausted");
      return { proposal: null, outcome: "none" };
    });
    const [outcome] = await runFieldFillJob(
      ctx.db,
      { entity: "product", recordId: show.id, fields: ["categoryId"], runId },
      { enqueue, produce },
    );
    expect(produce).toHaveBeenCalledTimes(timing === "before delivery" ? 0 : 1);
    expect(enqueue).not.toHaveBeenCalled();
    expect(await runFieldAnswerCount(ctx.db, runId)).toBe(
      timing === "after completion" ? 1 : 0,
    );
    const completed = { inputHash: expect.any(String) };
    expect(outcome).toMatchObject(
      timing === "after completion"
        ? completed
        : { result: "skipped", inputHash: null },
    );
  });

  it("returns transient failures to the queue without caching an empty answer", async () => {
    const { show } = await fixture();
    const job = {
      entity: "product",
      recordId: show.id,
      fields: ["categoryId"],
    };
    await expect(
      runFieldFillJob(ctx.db, job, {
        produce: async () => {
          throw new Error("Synthetic timeout");
        },
      }),
    ).rejects.toThrow("Synthetic timeout");
    expect(
      await readFieldGuess(ctx.db, "product", show.id, "categoryId"),
    ).toBeNull();
  });

  it("queues an exhausted overflow once and records the included model that answers on retry", async () => {
    const seller = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic shop",
      notes: "Synthetic receipt evidence. ".repeat(1500),
    });
    const category = await insertFieldsFixture(ctx.db, "spendingCategory", {
      name: "Synthetic outdoor gear",
    });
    const job = {
      entity: "vendor",
      recordId: seller.id,
      fields: ["defaultSpendingCategoryId"],
    };
    const enqueue = vi.fn(async () => true);
    const actual = supportedChatModelSchema.options.find(
      (model) => model !== SELECTION_OVERFLOW_FEATURE.model,
    );
    if (!actual) throw new Error("Missing alternative chat model");
    const original = runFeature.runStructuredFeature;
    const attempts: string[] = [];
    const spy = vi
      .spyOn(runFeature, "runStructuredFeature")
      .mockImplementation(async (spec, request, usage) => {
        if (preparingAiInputs()) return original(spec, request, usage);
        expect(spec.feature).toBe("selection-overflow");
        attempts.push(usage.funding ?? "unrestricted");
        if (attempts.length === 1)
          throw new GatewayProviderStopError("funding", 402, "Exhausted");
        usage.onAnswered?.(actual);
        return {
          selectedId: category.shortcode,
          confidence: "high",
          reasoning: "Fixture",
        };
      });
    try {
      const run = () => runFieldFillJob(ctx.db, job, { enqueue });
      expect(await run()).toMatchObject([
        { result: "skipped", inputHash: null },
      ]);
      expect(attempts).toEqual(["included"]);
      expect(enqueue).toHaveBeenCalledTimes(1);
      const [retry] = await run();
      // Overflow picks carry no numeric probability. Keep the stored field
      // untouched and expose the answer only through the inspector.
      expect(retry?.result).toBe("kept");
      expect(
        await readFieldGuess(
          ctx.db,
          "vendor",
          seller.id,
          "defaultSpendingCategoryId",
        ),
      ).toMatchObject({
        model: actual,
        value: category.shortcode,
        unscored: true,
      });
      expect(await run()).toEqual([retry]);
      expect(attempts).toEqual(["included", "included"]);
      expect(
        await getDb(ctx.db)
          .select({ model: answer.model, tier: answer.tier })
          .from(answer)
          .where(eq(answer.inputHash, retry?.inputHash ?? "")),
      ).toEqual([{ model: actual, tier: SELECTION_OVERFLOW_FEATURE.tier }]);
    } finally {
      spy.mockRestore();
    }
  });

  it("queues only an unfunded category, retries the other credit route and reuses its answer", async () => {
    const { show } = await fixture();
    const category = await insertFieldsFixture(ctx.db, "productCategory", {
      name: "Synthetic gear",
    });
    const job = {
      entity: "product",
      recordId: show.id,
      fields: ["categoryId"],
    };
    const models: string[] = [];
    const enqueue = vi.fn(async () => true);
    const run = () =>
      runFieldFillJob(ctx.db, job, {
        enqueue,
        produce: async (input) => {
          const [prepared] = await prepareFieldQuestions(ctx.db, [input]);
          expect(prepared?.questions.length).toBeGreaterThan(0);
          expect(
            prepared?.questions.every((q) => q.model === input.includedModel),
          ).toBe(true);
          models.push(input.includedModel ?? "paid");
          if (models.length < 4)
            throw new GatewayProviderStopError("funding", 402, "Exhausted");
          return {
            proposal: {
              value: category.id,
              label: null,
              confidence: 1,
              runnerUp: null,
            },
            outcome: "synthetic",
          };
        },
      });
    expect(await run()).toMatchObject([{ result: "skipped", inputHash: null }]);
    expect(enqueue).toHaveBeenCalledExactlyOnceWith(
      { version: 4, kind: "field_fill", ...job },
      { delaySeconds: expect.any(Number) },
    );
    expect(
      await readFieldGuess(ctx.db, "product", show.id, "categoryId"),
    ).toBeNull();
    const [retry] = await run();
    expect(retry?.result).toBe("review");
    expect(await run()).toEqual([retry]);
    expect(models).toEqual([
      INCLUDED_DECISION_MODEL,
      CHAT_CLASSIFIER_MODEL,
      INCLUDED_DECISION_MODEL,
      CHAT_CLASSIFIER_MODEL,
    ]);
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(
      await readFieldGuess(ctx.db, "product", show.id, "categoryId"),
    ).toMatchObject({ value: category.shortcode });
    const [stored] = await getDb(ctx.db)
      .select()
      .from(product)
      .where(eq(product.id, show.id));
    expect(stored?.categoryId).toBeNull();
  });

  it("retains the primary funding retry when the fallback is misconfigured", async () => {
    const { show } = await fixture();
    const category = await insertFieldsFixture(ctx.db, "productCategory", {
      name: "Synthetic gear",
    });
    const runId = await ensureRun(ctx.db, ctx.actor, { purpose: "ai_suggest" });
    const job = {
      entity: "product",
      recordId: show.id,
      fields: ["categoryId"],
      runId,
    };
    const enqueue = vi.fn(async () => true);
    const attempts: string[] = [];
    const run = () =>
      runFieldFillJob(ctx.db, job, {
        enqueue,
        produce: async ({ includedModel }) => {
          attempts.push(includedModel ?? "paid");
          if (attempts.length === 1)
            throw new GatewayProviderStopError("funding", 402, "Exhausted");
          if (attempts.length === 2)
            throw new Error("Fallback failed", {
              cause: new GatewayProviderStopError(
                "configuration",
                401,
                "Invalid credential",
              ),
            });
          return {
            proposal: {
              value: category.id,
              label: null,
              confidence: 1,
              runnerUp: null,
            },
            outcome: "synthetic",
          };
        },
      });
    expect(await run()).toMatchObject([{ result: "skipped", inputHash: null }]);
    expect(enqueue).toHaveBeenCalledExactlyOnceWith(
      { version: 4, kind: "field_fill", ...job },
      { delaySeconds: expect.any(Number) },
    );
    expect(
      await readFieldGuess(ctx.db, "product", show.id, "categoryId"),
    ).toBeNull();
    expect(await run()).toMatchObject([{ result: "review" }]);
    expect(attempts).toEqual([
      INCLUDED_DECISION_MODEL,
      CHAT_CLASSIFIER_MODEL,
      INCLUDED_DECISION_MODEL,
    ]);
    expect(enqueue).toHaveBeenCalledTimes(1);
  });

  it("does not treat a provider configuration error as credit exhaustion", async () => {
    const { show } = await fixture();
    const enqueue = vi.fn(async () => true);
    const produce = vi.fn(async () => {
      throw new Error("Gateway failed", {
        cause: new GatewayProviderStopError(
          "configuration",
          401,
          "Invalid credential",
        ),
      });
    });
    const result = await runFieldFillJob(
      ctx.db,
      { entity: "product", recordId: show.id, fields: ["categoryId"] },
      { produce, enqueue },
    );
    expect(result).toMatchObject([
      {
        result: "skipped",
        reason: expect.stringContaining("Invalid credential"),
      },
    ]);
    expect(produce).toHaveBeenCalledTimes(1);
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("keeps a category prediction independent of edits and retires it when the taxonomy changes", async () => {
    const current = await insertFieldsFixture(ctx.db, "productCategory", {
      name: "Synthetic clothing",
    });
    const predicted = await insertFieldsFixture(ctx.db, "productCategory", {
      name: "Synthetic jackets",
    });
    const subject = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic rain jacket",
      categoryId: current.id,
    });
    const researchBasis = async () =>
      (
        await readResearchBasis(ctx.db, {
          entity: "product",
          id: subject.shortcode,
          field: "categoryId",
        })
      ).basis;
    const initialResearch = await researchBasis();
    const job = {
      entity: "product",
      recordId: subject.id,
      fields: ["categoryId"],
    };
    let calls = 0;
    const run = () =>
      runFieldFillJob(ctx.db, job, {
        produce: async (input) => {
          calls++;
          expect(input.row).not.toHaveProperty("categoryId");
          return {
            proposal: {
              value: predicted.id,
              label: null,
              confidence: 1,
              runnerUp: null,
            },
            outcome: "synthetic",
          };
        },
      });
    const [prepared] = await prepareSavedFields(ctx.db, [
      { entity: "product", recordId: subject.id, field: "categoryId" },
    ]);
    expect(prepared?.basis).toBeDefined();
    expect(prepared?.basis).not.toHaveProperty("categoryId");
    expect(JSON.stringify(prepared?.basis)).not.toContain(current.shortcode);
    const [first] = await run();
    expect(first?.result).toBe("kept");
    const origin = () =>
      describeFieldOrigin(ctx.db, "product", subject.id, "categoryId");
    expect(await origin()).toMatchObject({
      holder: "person",
      guess: { value: predicted.shortcode },
    });
    const [stored] = await getDb(ctx.db)
      .select()
      .from(product)
      .where(eq(product.id, subject.id));
    expect(stored?.categoryId).toBe(current.id);
    await setFieldsFixture(ctx.db, "product", subject.id, {
      categoryId: predicted.id,
    });
    expect((await run())[0]?.inputHash).toBe(first?.inputHash);
    expect(await researchBasis()).toBe(initialResearch);
    expect(calls).toBe(1);
    expect(await origin()).toMatchObject({
      holder: "person",
      guess: { value: predicted.shortcode },
    });
    await insertFieldsFixture(ctx.db, "productCategory", {
      name: "Synthetic rainwear",
    });
    expect(await researchBasis()).not.toBe(initialResearch);
    expect(await origin()).toMatchObject({ holder: "person", guess: null });
    expect((await run())[0]?.inputHash).not.toBe(first?.inputHash);
    expect(calls).toBe(2);
  });

  it("schedules one review sweep for prior category answers after committed taxonomy edits", async () => {
    const cat = await insertFieldsFixture(ctx.db, "productCategory", {
      name: "Synthetic old group",
    });
    const productRow = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic pinned product",
      categoryId: cat.id,
    });
    await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic uncovered product",
    });
    await runFieldFillJob(
      ctx.db,
      { entity: "product", recordId: productRow.id, fields: ["categoryId"] },
      { produce: async () => ({ proposal: null, outcome: "none" }) },
    );
    const seller = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic seller",
    });
    const order = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: seller.id,
      date: "2026-01-01",
    });
    const item = (productId: typeof productRow.id | null) =>
      insertFieldsFixture(ctx.db, "expense", {
        purchaseId: order.id,
        productId,
        name: "Synthetic item",
        date: "2026-01-01",
        lineKind: "principal",
        cost: 200n,
        costType: "materials",
        trade: "other",
      });
    const linked = await item(productRow.id);
    const unrelated = await item(null);
    for (const line of [linked, unrelated])
      await runFieldFillJob(
        ctx.db,
        {
          entity: "expense",
          recordId: line.id,
          fields: ["spendingCategoryId"],
        },
        { produce: async () => ({ proposal: null, outcome: "none" }) },
      );
    const queue = captureBackgroundQueue();
    try {
      const edit = (rollback: boolean) =>
        withTransactionDatabase(ctx.db, async (tx) => {
          await updateProductCategory(
            tx,
            cat.shortcode,
            { name: "Synthetic new group" },
            ctx.actor,
          );
          await updateProductCategory(
            tx,
            cat.shortcode,
            { description: "Synthetic details" },
            ctx.actor,
          );
          if (rollback) throw new Error("Discard taxonomy edit");
        });
      const runs = () =>
        getDb(ctx.db)
          .select({ input: runTable.input })
          .from(runTable)
          .where(eq(runTable.cause, "evidence_changed"));
      await expect(edit(true)).rejects.toThrow("Discard taxonomy edit");
      expect(await runs()).toEqual([]);
      await updateProductCategory(
        ctx.db,
        cat.shortcode,
        { stockTracked: true },
        ctx.actor,
      );
      expect(await runs()).toEqual([]);
      expect(
        queue.messages.filter(
          (m) => m.version === 4 && m.kind === "taxonomy_refresh",
        ),
      ).toEqual([]);
      await edit(false);
      const jobs = queue.messages.filter(
        (m) => m.version === 4 && m.kind === "taxonomy_refresh",
      );
      expect(jobs).toHaveLength(1);
      for (const job of jobs) await executeBackgroundJobV4(ctx.db, job);
      expect(await runs()).toEqual([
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
                      filters: { ids: [linked.shortcode] },
                    },
                    {
                      entity: "product",
                      fields: ["categoryId"],
                      filters: { ids: [productRow.shortcode] },
                    },
                  ],
                },
              },
            ],
          },
        },
      ]);
      expect(
        queue.messages.some((m) => m.version === 4 && m.kind === "run_step"),
      ).toBe(true);

      const unused = await insertFieldsFixture(ctx.db, "productCategory", {
        name: "Synthetic empty group",
      });
      await updateProductCategory(
        ctx.db,
        unused.shortcode,
        { spendingCategoryMode: "blocked" },
        ctx.actor,
      );
      expect(
        queue.messages
          .filter((m) => m.version === 4 && m.kind === "taxonomy_refresh")
          .at(-1),
      ).toMatchObject({ catalogs: ["linkedSpending"] });
    } finally {
      queue.restore();
    }
  });

  it("rechecks prior category answers when a brand sibling's precedent changes", async () => {
    const brand = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Alpine",
    });
    const otherBrand = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Summit",
    });
    const shells = await insertFieldsFixture(ctx.db, "productCategory", {
      name: "Synthetic shells",
    });
    const fleece = await insertFieldsFixture(ctx.db, "productCategory", {
      name: "Synthetic fleece",
    });
    const add = (name: string, brandId: typeof brand.id | null) =>
      insertFieldsFixture(ctx.db, "product", { name, brandId });
    const source = await add("Synthetic source", brand.id);
    const peer = await add("Synthetic peer", brand.id);
    const otherPeer = await add("Synthetic other peer", otherBrand.id);
    const unbranded = await add("Synthetic unbranded", null);
    await add("Synthetic peer without an answer", brand.id);
    const produce = vi.fn(async () => ({ proposal: null, outcome: "none" }));
    const predict = async (recordId: string) => {
      const [outcome] = await runFieldFillJob(
        ctx.db,
        { entity: "product", recordId, fields: ["categoryId"] },
        { produce },
      );
      return outcome?.inputHash;
    };
    for (const { id } of [source, peer, otherPeer, unbranded])
      await predict(id);

    const context = entityKernelContextSchema.parse(
      createTestRequestContext(ctx.db, { auth: { userId: ctx.actor.userId } }),
    );
    const edit = (data: Parameters<typeof updateProduct>[2], db = ctx.db) =>
      updateProduct(db, source.id, data, ctx.actor);
    const queue = captureBackgroundQueue();
    // Siblings are asked about their category only. An edited Product's own
    // basis refresh names no fields and is not under test here.
    const requeued = () =>
      queue.messages
        .splice(0)
        .flatMap((m) =>
          m.version === 4 && m.kind === "field_fill" && m.fields
            ? [{ recordId: m.recordId, fields: m.fields }]
            : [],
        )
        .sort((a, b) => a.recordId.localeCompare(b.recordId));
    const categoryJobs = (...rows: { id: string }[]) =>
      rows
        .map(({ id }) => ({ recordId: id, fields: ["categoryId"] }))
        .sort((a, b) => a.recordId.localeCompare(b.recordId));
    try {
      // Without a held category, the source is nobody's precedent.
      await edit({ name: "Synthetic renamed source" });
      expect(requeued()).toEqual([]);

      const before = await predict(peer.id);
      await expect(
        withTransactionDatabase(ctx.db, async (tx) => {
          await edit({ categoryId: shells.id }, tx);
          throw new Error("Discard category edit");
        }),
      ).rejects.toThrow("Discard category edit");
      expect(requeued()).toEqual([]);
      expect(await predict(peer.id)).toBe(before);

      // Two edits in one transaction ask each sibling once.
      await withTransactionDatabase(ctx.db, async (tx) => {
        await edit({ categoryId: shells.id }, tx);
        await edit({ categoryId: fleece.id }, tx);
      });
      expect(requeued()).toEqual(categoryJobs(peer));
      const calls = produce.mock.calls.length;
      expect(await predict(peer.id)).not.toBe(before);
      expect(produce).toHaveBeenCalledTimes(calls + 1);
      // The refreshed answer neither writes the sibling nor asks about others.
      const [stored] = await getDb(ctx.db)
        .select()
        .from(product)
        .where(eq(product.id, peer.id));
      expect(stored?.categoryId).toBeNull();
      expect(requeued()).toEqual([]);

      await edit({ name: "Synthetic precedent" });
      expect(requeued()).toEqual(categoryJobs(peer));

      await edit({ brandId: otherBrand.shortcode });
      expect(requeued()).toEqual(categoryJobs(peer, otherPeer));

      await edit({ categoryId: null });
      expect(requeued()).toEqual(categoryJobs(otherPeer));
      await edit({ name: "Synthetic released source" });
      expect(requeued()).toEqual([]);

      // Keeping, or undoing, a category Cubby wrote decides it as well.
      for (const action of ["keep", "clear"]) {
        const written = await add(`Synthetic ${action}`, otherBrand.id);
        await getDb(ctx.db)
          .update(product)
          .set({ categoryId: shells.id })
          .where(eq(product.id, written.id));
        const [receipt] = await getDb(ctx.db)
          .insert(auditLog)
          .values({
            entityKind: "product",
            entityId: written.id,
            action: "update",
            userId: ctx.actor.userId,
            channel: "system",
            createdAt: sql`clock_timestamp()`,
            changes: { categoryId: { from: fleece.id, to: shells.id } },
            provenance: {
              scope: {
                kind: FIELDS_SCOPE,
                key: recordScopeKey("product", written.id),
              },
              version: 7,
              inputs: [],
            },
          })
          .returning();
        requeued();
        expect(
          await request("fieldAuthority.apply", {
            entity: "product",
            id: written.shortcode,
            field: "categoryId",
            action,
            suggestionId: encodeAuditCursor(receipt!),
          }),
        ).toMatchObject({ ok: true });
        expect(requeued()).toEqual(categoryJobs(source, otherPeer));
      }

      await edit({ categoryId: shells.id });
      requeued();
      await executeEntity(context, {
        action: "delete",
        entity: "product",
        ids: [source.shortcode],
      });
      expect(requeued()).toEqual(categoryJobs(otherPeer));

      // A merge can hand a held category its first brand.
      const keeper = await insertFieldsFixture(ctx.db, "product", {
        name: "Synthetic keeper",
        categoryId: shells.id,
      });
      const duplicate = await add("Synthetic duplicate", otherBrand.id);
      requeued();
      await executeEntity(context, {
        action: "merge",
        entity: "product",
        data: { keepId: keeper.shortcode, mergeIds: [duplicate.shortcode] },
      });
      expect(requeued()).toEqual(categoryJobs(otherPeer));
    } finally {
      queue.restore();
    }
  });

  it("invalidates product category predictions on taxonomy and brand/image changes without false invalidation on unrelated metadata", async () => {
    const brand = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Alpine",
    });
    const group = await insertFieldsFixture(ctx.db, "productCategory", {
      name: "Synthetic apparel",
      groupOnly: true,
    });
    const leaf = await insertFieldsFixture(ctx.db, "productCategory", {
      name: "Synthetic shells",
      parentId: group.id,
      sortOrder: 0,
    });
    const peer = await insertFieldsFixture(ctx.db, "productCategory", {
      name: "Synthetic fleece",
      parentId: group.id,
      sortOrder: 1,
    });
    const spend = await insertFieldsFixture(ctx.db, "spendingCategory", {
      name: "Synthetic gear spend",
    });
    const subject = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic alpine shell",
      brandId: brand.id,
      model: "ALP-1",
      notes: "Synthetic storm coat",
    });
    const job = {
      entity: "product",
      recordId: subject.id,
      fields: ["categoryId"],
    };
    let calls = 0;
    const run = async () => {
      const [outcome] = await runFieldFillJob(ctx.db, job, {
        produce: async () => {
          calls++;
          return {
            proposal: {
              value: leaf.id,
              label: null,
              confidence: 1,
              runnerUp: null,
            },
            outcome: "synthetic",
          };
        },
      });
      return outcome?.inputHash ?? null;
    };
    const db = getDb(ctx.db);
    let lastHash = await run();
    expect(lastHash).toBeTruthy();
    expect(calls).toBe(1);
    const expectStaysValid = async () => {
      expect(
        await readFieldGuess(ctx.db, "product", subject.id, "categoryId"),
      ).toMatchObject({ value: leaf.shortcode });
      expect(await run()).toBe(lastHash);
    };
    const expectInvalidated = async () => {
      expect(
        await readFieldGuess(ctx.db, "product", subject.id, "categoryId"),
      ).toBeNull();
      const next = await run();
      expect(next).not.toBe(lastHash);
      lastHash = next;
    };

    // Unrelated category metadata and empty group-only nodes never invalidate.
    await db
      .update(productCategory)
      .set({
        emoji: "🧥",
        stockTracked: false,
        commodity: true,
        spendingCategoryMode: "mapped",
        spendingCategoryId: spend.id,
      })
      .where(eq(productCategory.id, leaf.id));
    await expectStaysValid();

    const emptyGroup = await insertFieldsFixture(ctx.db, "productCategory", {
      name: "Synthetic empty group",
      groupOnly: true,
    });
    await expectStaysValid();
    expect(calls).toBe(1);

    // Every taxonomy change that alters choices, paths or ranking invalidates.
    await db
      .update(productCategory)
      .set({ name: "Synthetic outerwear" })
      .where(eq(productCategory.id, group.id));
    await expectInvalidated();

    await db
      .update(productCategory)
      .set({ aliases: ["hardshell"] })
      .where(eq(productCategory.id, leaf.id));
    await expectInvalidated();

    await db
      .update(productCategory)
      .set({ description: "Waterproof shell layers" })
      .where(eq(productCategory.id, leaf.id));
    await expectInvalidated();

    await db
      .update(productCategory)
      .set({ sortOrder: 5 })
      .where(eq(productCategory.id, leaf.id));
    await expectInvalidated();

    await db
      .update(productCategory)
      .set({ parentId: emptyGroup.id })
      .where(eq(productCategory.id, peer.id));
    await expectInvalidated();

    await db
      .update(productCategory)
      .set({ groupOnly: true })
      .where(eq(productCategory.id, peer.id));
    await expectInvalidated();

    await db
      .update(productCategory)
      .set({ deletedAt: new Date() })
      .where(eq(productCategory.id, leaf.id));
    await expectInvalidated();

    // Brand rename changes the rendered prompt and invalidates the prediction.
    await db
      .update(vendor)
      .set({ name: "Synthetic Summit" })
      .where(eq(vendor.id, brand.id));
    await expectInvalidated();

    // Retained image evidence also retires earlier research.
    const target = {
      entity: "product" as const,
      id: subject.shortcode,
      field: "categoryId",
    };
    const beforePhoto = await readResearchBasis(ctx.db, target);
    const photo = await createUploadedImageRecord(ctx.db, {
      key: "tests/invalidation-shell.jpg",
      filename: "shell.jpg",
      contentType: "image/jpeg",
      size: 64,
    });
    await db
      .update(image)
      .set({ sha256: "d".repeat(64) })
      .where(eq(image.id, photo.id));
    await insertEntityAttachments(ctx.db, [
      {
        entityId: subject.id,
        imageId: photo.id,
        purpose: "item",
        sortOrder: 0,
      },
    ]);
    await db.insert(aiAnalysis).values({
      entityKind: "image",
      entityId: photo.id,
      feature: "image-description",
      model: "synthetic",
      promptVersion: "test",
      inputFingerprint: JSON.stringify({
        sourceContentHash: "d".repeat(64),
      }),
      result: { description: "Synthetic storm parka" },
    });
    await expectInvalidated();
    expect((await readResearchBasis(ctx.db, target)).basis).not.toBe(
      beforePhoto.basis,
    );
  });

  it("builds identical model inputs for saved and interactive product category suggestions without leaking taxonomy hashes", async () => {
    const brand = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Peak",
    });
    const group = await insertFieldsFixture(ctx.db, "productCategory", {
      name: "Synthetic outerwear",
      groupOnly: true,
    });
    const jacket = await insertFieldsFixture(ctx.db, "productCategory", {
      name: "Synthetic rain jackets",
      parentId: group.id,
      aliases: ["anorak"],
    });
    const current = await insertFieldsFixture(ctx.db, "productCategory", {
      name: "Synthetic packs",
      parentId: group.id,
    });
    await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic sibling shell",
      brandId: brand.id,
      categoryId: jacket.id,
    });
    const subject = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic storm anorak",
      brandId: brand.id,
      model: "STM-4",
      notes: "Waterproof. ".repeat(60) + "Seam-sealed hood",
      categoryId: current.id,
    });
    const photo = await createUploadedImageRecord(ctx.db, {
      key: "tests/parity-anorak.jpg",
      filename: "anorak.jpg",
      contentType: "image/jpeg",
      size: 64,
    });
    await getDb(ctx.db)
      .update(image)
      .set({ sha256: "c".repeat(64) })
      .where(eq(image.id, photo.id));
    await insertEntityAttachments(ctx.db, [
      {
        entityId: subject.id,
        imageId: photo.id,
        purpose: "item",
        sortOrder: 0,
      },
    ]);
    await getDb(ctx.db)
      .insert(aiAnalysis)
      .values({
        entityKind: "image",
        entityId: photo.id,
        feature: "image-description",
        model: "synthetic",
        promptVersion: "test",
        inputFingerprint: JSON.stringify({
          sourceContentHash: "c".repeat(64),
        }),
        result: { description: "Synthetic hooded rain shell" },
      });

    // Saved path: prepareFieldQuestions through runFieldFillJob.
    let savedChoiceInput: unknown;
    await runFieldFillJob(
      ctx.db,
      { entity: "product", recordId: subject.id, fields: ["categoryId"] },
      {
        produce: async (input) => {
          const [prepared] = await prepareFieldQuestions(ctx.db, [input]);
          savedChoiceInput = prepared?.questions.find(
            (q) =>
              typeof q.input === "object" &&
              q.input !== null &&
              "state" in q.input,
          )?.input;
          return {
            proposal: {
              value: jacket.id,
              label: null,
              confidence: 1,
              runnerUp: null,
            },
            outcome: "synthetic",
          };
        },
      },
    );
    expect(savedChoiceInput).toBeDefined();
    expect(JSON.stringify(savedChoiceInput)).toContain("Seam-sealed hood");
    expect(JSON.stringify(savedChoiceInput)).not.toContain("Taxonomy basis:");
    expect(JSON.stringify(savedChoiceInput)).not.toContain(current.shortcode);
    expect(JSON.stringify(savedChoiceInput)).toContain(
      "Synthetic hooded rain shell",
    );
    expect(JSON.stringify(savedChoiceInput)).toContain(
      "Synthetic sibling shell -> Synthetic rain jackets",
    );

    const runId = await ensureRun(ctx.db, ctx.actor, { purpose: "ai_suggest" });
    const captureInteractive = async (
      basis: Record<string, string | null>,
      entityId: string | undefined = subject.shortcode,
    ) => {
      const captured: unknown[] = [];
      const decisionPort: DecisionPort = vi.fn(async (input) => {
        captured.push(input);
        const entries = Object.entries(input.questions.selection.criteria);
        const [choice] = entries[0]!;
        return {
          answers: {
            selection: {
              type: "choice" as const,
              choice,
              confidence: 0.9,
              probabilities: Object.fromEntries(
                entries.map(([key]) => [
                  key,
                  key === choice ? 0.9 : 0.1 / (entries.length - 1),
                ]),
              ),
            },
          },
        };
      });
      await withAiInputs(false, () =>
        suggestFields(
          ctx.db,
          { runId },
          {
            entity: "product",
            ...(entityId ? { entityId } : {}),
            targets: ["categoryId"],
            basisMode: "provided",
            basis,
          },
          { decisionPort },
        ),
      );
      return captured[0];
    };

    const recordBasis = {
      name: subject.name,
      brandId: brand.shortcode,
      model: subject.model,
      notes: subject.notes,
    };
    // Interactive caller omitting hidden classificationEvidence (table cell / API).
    const interactiveWithoutEvidence = await captureInteractive(recordBasis);
    expect(interactiveWithoutEvidence).toEqual(savedChoiceInput);

    // Interactive caller forwarding raw record.classificationEvidence with
    // current categoryId still sends the same model input.
    const rawEvidence = await getProductClassificationEvidence(
      ctx.db,
      subject.id,
    );
    expect(rawEvidence).not.toContain("Taxonomy basis:");
    const interactiveWithRawEvidence = await captureInteractive({
      ...recordBasis,
      categoryId: current.shortcode,
      classificationEvidence: rawEvidence,
    });
    expect(interactiveWithRawEvidence).toEqual(savedChoiceInput);

    // Unsaved draft edits in interactive mode still flow into the model input.
    const draftEdited = await captureInteractive({
      ...recordBasis,
      name: "Synthetic draft poncho",
    });
    expect(JSON.stringify(draftEdited)).toContain("Synthetic draft poncho");
    expect(JSON.stringify(draftEdited)).toContain(
      "Synthetic hooded rain shell",
    );

    // Interactive suggestions on a saved Product must not suppress an ancestor
    // pick when the caller forwards the saved categoryId override in basis.
    const childCategory = await insertFieldsFixture(ctx.db, "productCategory", {
      name: "Synthetic hardshells",
      parentId: jacket.id,
    });
    await getDb(ctx.db)
      .update(product)
      .set({ categoryId: childCategory.id })
      .where(eq(product.id, subject.id));
    const pickParentPort: DecisionPort = async (input) => {
      const entries = Object.entries(input.questions.selection.criteria);
      const match = entries.find(([, label]) =>
        label.endsWith("Synthetic rain jackets"),
      );
      if (!match) throw new Error("Missing parent product category choice");
      return {
        answers: {
          selection: {
            type: "choice" as const,
            choice: match[0],
            confidence: 0.92,
            probabilities: Object.fromEntries(
              entries.map(([key]) => [
                key,
                key === match[0] ? 0.92 : 0.08 / (entries.length - 1),
              ]),
            ),
          },
        },
      };
    };
    const { result: ancestorOut } = await withAiInputs(false, () =>
      suggestFields(
        ctx.db,
        { runId },
        {
          entity: "product",
          entityId: subject.shortcode,
          targets: ["categoryId"],
          basisMode: "provided",
          basis: {
            ...recordBasis,
            categoryId: childCategory.shortcode,
          },
        },
        { decisionPort: pickParentPort },
      ),
    );
    expect(ancestorOut.suggestions.categoryId).toMatchObject({
      value: jacket.shortcode,
      label: "Synthetic rain jackets",
    });
  });

  it("offers even a maximally confident field answer for explicit review", async () => {
    const { show, guessed } = await fixture();
    const outcomes = await runFieldFillJob(
      ctx.db,
      {
        entity: "product",
        recordId: show.id,
        fields: ["brandId"],
      },
      {
        produce: async () => ({
          proposal: {
            value: guessed.id,
            label: null,
            confidence: 1,
            runnerUp: null,
          },
          outcome: "synthetic",
        }),
      },
    );
    expect(outcomes).toEqual([
      expect.objectContaining({ field: "brandId", result: "review" }),
    ]);
    expect(
      await readFieldGuess(ctx.db, "product", show.id, "brandId"),
    ).toMatchObject({
      value: guessed.shortcode,
    });
    await getDb(ctx.db)
      .update(product)
      .set({ model: "New variant" })
      .where(eq(product.id, show.id));
    expect(
      await readFieldGuess(ctx.db, "product", show.id, "brandId"),
    ).toBeNull();
    await executeEntity(
      entityKernelContextSchema.parse(
        createTestRequestContext(ctx.db, {
          auth: { userId: ctx.actor.userId },
        }),
      ),
      {
        action: "update",
        entity: "product",
        id: show.shortcode,
        data: { brandId: guessed.shortcode },
      },
    );
    expect(
      await readFieldGuess(ctx.db, "product", show.id, "brandId"),
    ).toBeNull();
  });

  it("restores the audited prior value through the Product writer and refuses replay", async () => {
    const { show, original, guessed } = await fixture();
    await getDb(ctx.db)
      .update(product)
      .set({ brandId: guessed.id })
      .where(eq(product.id, show.id));
    const receipt = await seedCubbyBrand(show.id, original.id, guessed.id);
    expect(await undo(show.shortcode, receipt)).toMatchObject({
      ok: true,
      data: { holder: "person" },
    });
    const [row] = await getDb(ctx.db)
      .select()
      .from(product)
      .where(eq(product.id, show.id));
    expect(row?.brandId).toBe(original.id);
    expect(await undo(show.shortcode, receipt)).toMatchObject({
      code: "CONFLICT",
      reason: "FIELD_DECISION_STALE",
    });
  });

  it("rejects an old inverse even after the field returns to the same value", async () => {
    const { show, original, guessed } = await fixture();
    await getDb(ctx.db)
      .update(product)
      .set({ brandId: guessed.id })
      .where(eq(product.id, show.id));
    const receipt = await seedCubbyBrand(show.id, null, guessed.id, "1");
    await seedCubbyBrand(show.id, guessed.id, original.id, "2");
    await seedCubbyBrand(show.id, original.id, guessed.id, "3");
    expect(await undo(show.shortcode, receipt)).toMatchObject({
      code: "CONFLICT",
      reason: "FIELD_DECISION_STALE",
    });
    const [row] = await getDb(ctx.db)
      .select()
      .from(product)
      .where(eq(product.id, show.id));
    expect(row?.brandId).toBe(guessed.id);
  });

  it("keeps a later explicit member decision even when it confirms the guessed value", async () => {
    const { show, guessed } = await fixture();
    await getDb(ctx.db)
      .update(product)
      .set({ brandId: guessed.id })
      .where(eq(product.id, show.id));
    const receipt = await seedCubbyBrand(show.id, null, guessed.id, "1");
    expect(
      await request("fieldAuthority.apply", {
        entity: "product",
        id: show.shortcode,
        field: "brandId",
        action: "keep",
        suggestionId: receipt,
      }),
    ).toMatchObject({ ok: true, data: { holder: "person" } });
    expect(await undo(show.shortcode, receipt)).toMatchObject({
      code: "CONFLICT",
      reason: "FIELD_DECISION_STALE",
    });
    const [row] = await getDb(ctx.db)
      .select()
      .from(product)
      .where(eq(product.id, show.id));
    expect(row?.brandId).toBe(guessed.id);
  });
});
