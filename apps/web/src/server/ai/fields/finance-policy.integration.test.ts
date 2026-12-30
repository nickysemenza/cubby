import type { FieldSuggestionsInput } from "@cubby/schemas/ai";
import {
  parseEntityId,
  parseShortcodeFor,
  spendingCategoryShortcode,
} from "@cubby/schemas/identifiers";
import { INCLUDED_DECISION_MODEL } from "@cubby/schemas/values/ai/models";
import { moneyToMinor } from "@cubby/schemas/values/money";
import { fromPartial } from "@total-typescript/shoehorn";
import { eq } from "drizzle-orm";
import { expectStatementBudget } from "tooling/test/statement-budget";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  insertPurchaseEventRows,
  rejectPurchaseEventWhere,
} from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import { ensureRun } from "~/domains/run/server/repo/ensure-run";
import { rosterSuggestionTargetsPage } from "~/domains/run/server/service/suggestion-sweep";
import { kernelCtx } from "~/domains/run/server/service/suggestion-sweep.fixtures";
import * as classify from "~/server/ai/classify";
import type { DecisionPort } from "~/server/ai/decision-model";
import { preparingAiInputs } from "~/server/ai/evaluation-inputs";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { withCfEnv } from "~/server/cf-env";
import { getDb } from "~/server/db/helpers/core";
import {
  expense,
  financialTransactionAllocation,
  spendingCategory,
  vendor,
} from "~/server/db/schema";
import { answer } from "~/server/db/tables/field-provenance";
import { entityKernelContextSchema } from "~/server/entity-kernel/adapter";
import { executeEntity } from "~/server/entity-kernel/execute";
import { SHORTCODE_TABLE } from "~/server/generated/shortcode-tables.gen";
import { captureBackgroundQueue } from "~/server/testing/background-queue";
import { createTestRequestContext } from "~/server/testing/request-context";

import type { FieldAskInput } from "./field-question";
import { runFieldFillJob } from "./fill-job";
import { prepareSavedFields } from "./prepare";
import { prepareFieldQuestions, produceFieldAnswer } from "./produce";
import { applyDirectFieldAuthorityAction } from "./repo/direct-field-actions";
import { settleFieldEdits } from "./repo/field-decisions";
import { readFieldGuess } from "./repo/field-origin";
import { fieldsPlanOf, namedFieldsPlanOf } from "./repo/plan";
import { readFieldPrecedents } from "./repo/precedents";
import {
  savedRecordContext,
  savedSuggestionContext,
} from "./repo/saved-context";
import { readResearchBasis } from "./research-record";
import { suggestFields } from "./suggest";

// Failure modes: invented or deleted categories; lost parent context; policy
// proposals overwriting explicit decisions before a separate reviewed update.
// Only the external model response is supplied; roster/read/write paths are real.
function modelPicking(...needles: string[]) {
  return vi.fn<DecisionPort>(async (input) => {
    const entries = Object.entries(input.questions.selection.criteria);
    const winner = entries.find(([, label]) =>
      needles.some((needle) => label.includes(needle)),
    );
    if (!winner) throw new Error(`Missing model choice: ${needles.join(", ")}`);
    return {
      answers: {
        selection: {
          type: "choice",
          choice: winner[0],
          confidence: 0.95,
          probabilities: Object.fromEntries(
            entries.map(([key]) => [
              key,
              key === winner[0] ? 0.95 : 0.05 / (entries.length - 1),
            ]),
          ),
        },
      },
    };
  });
}

describe("reviewed finance suggestions", () => {
  const ctx = withTestDb();
  async function suggest(
    input: FieldSuggestionsInput,
    decisionPort: DecisionPort,
  ) {
    const runId = await ensureRun(ctx.db, ctx.actor, { purpose: "ai_suggest" });
    return suggestFields(ctx.db, { runId }, input, { decisionPort });
  }

  it.each(["purchase", "expense"] as const)(
    "%s selects a live child with parent context and applies only after review",
    async (entity) => {
      const parent = await insertWithShortcode(ctx.db, "spendingCategory", {
        name: "Fixture food",
        itemizationExpectation: "unknown",
        productExpectation: "unknown",
      });
      const child = await insertWithShortcode(ctx.db, "spendingCategory", {
        name: "Fixture dining",
        parentId: parent.id,
        itemizationExpectation: "not_expected",
        productExpectation: "not_expected",
      });
      await insertWithShortcode(ctx.db, "spendingCategory", {
        name: "Retired fixture dining",
        deletedAt: new Date(),
        itemizationExpectation: "unknown",
        productExpectation: "unknown",
      });
      const before = await getDb(ctx.db).select().from(spendingCategory);
      const decisionPort = modelPicking("Fixture food > Fixture dining");
      const result = await suggest(
        {
          entity,
          basisMode: "provided",
          targets: ["spendingCategoryId"],
          basis: {
            ...(entity === "expense" ? { lineKind: "principal" } : {}),
            merchant: "Fixture restaurant",
            sourceCategory: "Restaurants",
            rawDescription: "Dinner",
            displayLabel: "Restaurants",
            name: "Restaurants",
            vendor: "Fixture restaurant",
          },
        },
        decisionPort,
      );
      expect(result.suggestions.spendingCategoryId).toMatchObject({
        value: child.shortcode,
        operation: "set",
      });
      const request = decisionPort.mock.calls[0]![0];
      expect(request.state).toContain("Restaurants");
      const roster = Object.values(request.questions.selection.criteria).join(
        "\n",
      );
      expect(roster).not.toContain("Retired fixture dining");
      expect(await getDb(ctx.db).select().from(spendingCategory)).toEqual(
        before,
      );
    },
  );

  it("proposes a spendingCategory policy without writing it and applies it only after review", async () => {
    const parent = await insertWithShortcode(ctx.db, "spendingCategory", {
      name: "Fixture food",
      itemizationExpectation: "unknown",
      productExpectation: "unknown",
    });
    const policy = await suggest(
      {
        entity: "spendingCategory",
        basisMode: "provided",
        targets: ["itemizationExpectation"],
        basis: { name: "Fixture groceries", parentId: parent.shortcode },
      },
      modelPicking("not_expected:"),
    );
    expect(policy.suggestions.itemizationExpectation?.value).toBe(
      "not_expected",
    );
    expect(
      (
        await getDb(ctx.db)
          .select()
          .from(spendingCategory)
          .where(eq(spendingCategory.id, parent.id))
      )[0]?.itemizationExpectation,
    ).toBe("unknown");
    await executeEntity(
      entityKernelContextSchema.parse({
        ...createTestRequestContext(ctx.db),
        actorContext: ctx.actor,
      }),
      {
        action: "update",
        entity: "spendingCategory",
        id: spendingCategoryShortcode.parse(parent.shortcode),
        data: { itemizationExpectation: "not_expected" },
      },
    );
    expect(
      (
        await getDb(ctx.db)
          .select()
          .from(spendingCategory)
          .where(eq(spendingCategory.id, parent.id))
      )[0]?.itemizationExpectation,
    ).toBe("not_expected");
  });

  it("does not call the model or invent a category when no live roster exists", async () => {
    await insertWithShortcode(ctx.db, "spendingCategory", {
      name: "Deleted fixture",
      deletedAt: new Date(),
      itemizationExpectation: "unknown",
      productExpectation: "unknown",
    });
    const decisionPort = modelPicking("invented");
    const result = await suggest(
      {
        entity: "purchase",
        basisMode: "provided",
        targets: ["spendingCategoryId"],
        basis: { displayLabel: "Fixture dinner", notes: "Restaurant meal" },
      },
      decisionPort,
    );
    expect(result.suggestions.spendingCategoryId).toBeNull();
    expect(result.outcomes?.spendingCategoryId).toEqual({
      kind: "skipped",
      reason: "no_candidates",
    });
    expect(decisionPort).not.toHaveBeenCalled();
  });

  it("keeps high confidence vendor predictions out of itemization policy", async () => {
    const row = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic seller",
      itemizationExpectation: null,
    });
    const result = await runFieldFillJob(
      ctx.db,
      {
        entity: "vendor",
        recordId: row.id,
        fields: ["itemizationExpectation"],
      },
      {
        produce: async (input) => {
          expect(input.includedModel).toBe(INCLUDED_DECISION_MODEL);
          return {
            proposal: {
              value: "required",
              label: null,
              confidence: 1,
              runnerUp: null,
            },
            outcome: "synthetic",
          };
        },
      },
    );
    expect(result).toMatchObject([
      { field: "itemizationExpectation", result: "review" },
    ]);
    const [stored] = await getDb(ctx.db)
      .select()
      .from(vendor)
      .where(eq(vendor.id, row.id));
    expect(stored?.itemizationExpectation).toBe(null);
  });

  it.each([
    ["Amazon", "required"],
    ["BiRite groceries", "not_expected"],
    ["Unknown mixed retailer", "unknown"],
  ])(
    "returns a reviewed %s receipt proposal without changing explicit policy",
    async (name, expected) => {
      const row = await insertWithShortcode(ctx.db, "vendor", {
        name,
        itemizationExpectation: "not_expected",
      });
      const result = await suggest(
        {
          entity: "vendor",
          basisMode: "provided",
          targets: ["itemizationExpectation"],
          basis: { name },
        },
        modelPicking(`${expected}:`),
      );
      expect(result.suggestions.itemizationExpectation).toMatchObject({
        value: expected,
        operation: "set",
      });
      expect(
        (
          await getDb(ctx.db).select().from(vendor).where(eq(vendor.id, row.id))
        )[0]?.itemizationExpectation,
      ).toBe("not_expected");
    },
  );

  it.each(["purchase", "financialTransaction"] as const)(
    "%s resolves source/vendor evidence while leaving explicit itemization policy unchanged",
    async (entity) => {
      const row = await insertWithShortcode(ctx.db, "vendor", {
        name: "Home Depot",
        itemizationExpectation: "not_expected",
      });
      const decisionPort = modelPicking("required:");
      const result = await suggest(
        {
          entity,
          basisMode: "provided",
          targets: ["itemizationExpectation"],
          basis: {
            vendorId: row.shortcode,
            merchant: "Home Depot",
            sourceCategory: "Home improvement",
            notes: "Fixture hardware purchase",
          },
        },
        decisionPort,
      );
      expect(result.suggestions.itemizationExpectation?.value).toBe("required");
      expect(decisionPort.mock.calls[0]![0].state).toContain("Home Depot");
      expect(
        (
          await getDb(ctx.db).select().from(vendor).where(eq(vendor.id, row.id))
        )[0]?.itemizationExpectation,
      ).toBe("not_expected");
    },
  );

  it("offers category product policy independently from itemization policy", async () => {
    const result = await suggest(
      {
        entity: "spendingCategory",
        basisMode: "provided",
        targets: ["productExpectation", "itemizationExpectation"],
        basis: { name: "Fixture durable tools" },
      },
      modelPicking("Durable goods", "not_expected:"),
    );
    expect(result.suggestions.productExpectation?.value).toBe("required");
    expect(result.suggestions.itemizationExpectation?.value).toBe(
      "not_expected",
    );
    expect(await getDb(ctx.db).select().from(spendingCategory)).toHaveLength(0);
  });
});

// Failure modes: the current override or a sibling's reaches the model; a
// sweep writes a money record's override; an allocation change keeps an old
// answer or is missed between reading and asking; an unnamed job or an
// ordinary edit starts asking the whole ledger.
describe("scoped itemization reviews", () => {
  const ctx = withTestDb();
  const FIELD = "itemizationExpectation";
  type Reviewed = "purchase" | "financialTransaction";

  async function fixture() {
    const category = await insertWithShortcode(ctx.db, "spendingCategory", {
      name: "Synthetic hardware",
      itemizationExpectation: "unknown",
      productExpectation: "unknown",
    });
    const seller = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic depot",
    });
    const order = (displayLabel: string, itemizationExpectation?: "required") =>
      insertWithShortcode(ctx.db, "purchase", {
        vendorId: seller.id,
        spendingCategoryId: category.id,
        displayLabel,
        itemizationExpectation,
        date: "2026-09-01",
        notes: `Synthetic notes for ${displayLabel}`,
      });
    const purchase = await order("Synthetic shelf order");
    // Same Vendor and category, decided by a person: a precedent elsewhere.
    const sibling = await order("Synthetic sibling order", "required");
    // Seed a historical decision explicitly. Ordinary edits do not own this slot.
    await settleFieldEdits(
      ctx.db,
      ctx.actor,
      namedFieldsPlanOf("purchase"),
      sibling.id,
      {
        [FIELD]: { from: null, to: "required" },
      },
    );
    expect(
      await readFieldPrecedents(ctx.db, "purchase", FIELD, purchase.id),
    ).toHaveLength(1);
    const account = await insertWithShortcode(ctx.db, "financialAccount", {
      name: "Synthetic card",
      identity: { kind: "cash" },
    });
    const charge = await insertWithShortcode(ctx.db, "financialTransaction", {
      accountId: account.id,
      kind: "purchase",
      status: "posted",
      amount: moneyToMinor(30),
      merchant: "Synthetic depot web",
      rawDescription: "SYNTHETIC DEPOT 01",
      sourceCategory: "Home",
      spendingCategoryId: category.id,
      postedDate: "2026-09-01",
    });
    const link = (purchaseId: string, dollars: number) =>
      insertPurchaseEventRows(ctx.db, "FinancialTransactionAllocation", {
        transactionId: charge.id,
        purchaseId: parseEntityId("purchase", purchaseId),
        amountMinor: moneyToMinor(dollars),
      });
    await link(purchase.id, 10);
    return { seller, purchase, sibling, charge, link };
  }

  const context = () =>
    entityKernelContextSchema.parse({
      ...createTestRequestContext(ctx.db),
      actorContext: ctx.actor,
    });
  const override = (entity: Reviewed, shortcode: string) =>
    executeEntity(
      context(),
      entity === "purchase"
        ? {
            action: "update",
            entity,
            id: parseShortcodeFor(entity, shortcode),
            data: { itemizationExpectation: "not_expected" },
          }
        : {
            action: "update",
            entity,
            id: parseShortcodeFor(entity, shortcode),
            data: { itemizationExpectation: "not_expected" },
          },
    );
  const storedRow = async (entity: Reviewed, id: string) => {
    const table = SHORTCODE_TABLE[entity];
    const [row] = await getDb(ctx.db)
      .select()
      .from(table)
      .where(eq(table.id, parseEntityId(entity, id)));
    return row;
  };

  /** Runs one named review and records each prepared model question. */
  function sweeper(entity: Reviewed, recordId: string) {
    const asked: FieldAskInput[] = [];
    const states: string[] = [];
    const run = (fields: string[] | undefined = [FIELD]) =>
      runFieldFillJob(
        ctx.db,
        { entity, recordId, fields },
        {
          produce: async (input) => {
            const [prepared] = await prepareFieldQuestions(ctx.db, [input]);
            const [question] = prepared?.questions ?? [];
            if (!question) throw new Error("Missing prepared question");
            expect(question.model).toBe(INCLUDED_DECISION_MODEL);
            asked.push({ ...input, questions: prepared?.questions });
            states.push(
              fromPartial<{ state: string }>(question.input as object).state,
            );
            return {
              proposal: {
                value: "required",
                label: "Expected",
                confidence: 0.99,
                runnerUp: null,
              },
              outcome: "pick",
            };
          },
        },
      );
    return { run, asked, states };
  }

  it.each(["purchase", "financialTransaction"] as const)(
    "predicts %s once, under an edit too, without writing it",
    async (entity) => {
      const f = await fixture();
      const record = entity === "purchase" ? f.purchase : f.charge;
      const { run, states } = sweeper(entity, record.id);
      const before = await storedRow(entity, record.id);
      expect(namedFieldsPlanOf(entity)?.writes).not.toContain(FIELD);

      const [open] = await run();
      expect(open).toMatchObject({ field: FIELD, result: "review" });
      expect(await storedRow(entity, record.id)).toEqual(before);
      const guess = () => readFieldGuess(ctx.db, entity, record.id, FIELD);
      expect(await guess()).toMatchObject({ value: "required" });

      // The canonical record read, as the record's own form sends it.
      const [form] = await prepareSavedFields(ctx.db, [
        { entity, recordId: record.id, field: FIELD },
      ]);
      if (!form) throw new Error("Missing canonical basis");
      const port = modelPicking("required:");
      const runId = await ensureRun(ctx.db, ctx.actor, {
        purpose: "ai_suggest",
      });
      await suggestFields(
        ctx.db,
        { runId },
        {
          entity,
          entityId: record.shortcode,
          basisMode: "provided",
          targets: [FIELD],
          basis: form.basis,
        },
        { decisionPort: port },
      );
      expect(states).toEqual([port.mock.calls[0]![0].state]);
      expect(states[0]).toContain("Synthetic shelf order");
      expect(states[0]).not.toMatch(/precedent|sibling/i);

      const queue = captureBackgroundQueue();
      try {
        await override(entity, record.shortcode);
        expect(
          queue.messages.filter(
            (message) =>
              message.version === 4 &&
              message.kind === "field_fill" &&
              message.fields?.includes(FIELD),
          ),
        ).toEqual([]);
      } finally {
        queue.restore();
      }
      expect(await run()).toEqual([
        {
          field: FIELD,
          inputHash: open?.inputHash,
          result: "kept",
          reason: "A person holds this value",
        },
      ]);
      expect(states).toHaveLength(1);
      expect(await guess()).toMatchObject({ value: "required" });
      expect(await storedRow(entity, record.id)).toMatchObject({
        itemizationExpectation: "not_expected",
      });

      // A first prediction under an edit asks the identical question.
      await getDb(ctx.db).delete(answer);
      expect(await run()).toMatchObject([
        { result: "kept", inputHash: open?.inputHash },
      ]);
      expect(states[1]).toBe(states[0]);
    },
  );

  it.each(["purchase", "financialTransaction"] as const)(
    "asks %s only when the job names the field",
    async (entity) => {
      const f = await fixture();
      const record = entity === "purchase" ? f.purchase : f.charge;
      const produce = vi.fn(async () => ({ proposal: null, outcome: "none" }));
      const outcomes = await runFieldFillJob(
        ctx.db,
        { entity, recordId: record.id },
        { produce },
      );
      expect(outcomes.map((outcome) => outcome.field)).not.toContain(FIELD);
      for (const [input] of produce.mock.calls as unknown as [FieldAskInput][])
        expect(input.field).not.toBe(FIELD);
    },
  );

  it.each(["purchase", "financialTransaction"] as const)(
    "queues itemization only on an explicit %s sweep",
    async (entity) => {
      // Record sweeps would otherwise queue a job for every transaction.
      expect(fieldsPlanOf("financialTransaction")).toBeUndefined();
      expect(
        fieldsPlanOf("purchase")?.fields.map((field) => field.key),
      ).not.toContain(FIELD);
      const f = await fixture();
      const record = entity === "purchase" ? f.purchase : f.charge;
      const runId = await ensureRun(ctx.db, ctx.actor, {
        purpose: "ai_suggest",
      });
      const sendBatch = vi.fn(async () => {});
      await withCfEnv(
        fromPartial<Env>({ BACKGROUND_QUEUE: { sendBatch } }),
        () =>
          rosterSuggestionTargetsPage(
            ctx.db,
            runId,
            {
              entity,
              fields: [FIELD],
              filters: { ids: [record.shortcode] },
            },
            kernelCtx(ctx),
            0,
          ),
      );
      expect(sendBatch.mock.calls).toEqual([
        [
          [
            {
              body: expect.objectContaining({
                entity,
                recordId: record.id,
                fields: [FIELD],
                runId,
              }),
            },
          ],
        ],
      ]);
    },
  );

  it.each(["purchase", "financialTransaction"] as const)(
    "sends one included question for %s through the production producer",
    async (entity) => {
      const f = await fixture();
      const recordId = (entity === "purchase" ? f.purchase : f.charge).id;
      const original = classify.classifyWithDecisionModel;
      const sent: string[] = [];
      const spy = vi
        .spyOn(classify, "classifyWithDecisionModel")
        .mockImplementation(async (input) => {
          if (preparingAiInputs()) return original(input);
          expect(input.usage).toMatchObject({ funding: "included" });
          expect(input.decisionModel).toBe(INCLUDED_DECISION_MODEL);
          sent.push(input.subject);
          return original({ ...input, port: modelPicking("required:") });
        });
      try {
        const run = () =>
          runFieldFillJob(ctx.db, { entity, recordId, fields: [FIELD] });
        const [first] = await run();
        expect(first).toMatchObject({ result: "review" });
        expect(await run()).toEqual([first]);
      } finally {
        spy.mockRestore();
      }
      expect(sent).toHaveLength(1);
      expect(sent[0]).toContain("Synthetic shelf order");
    },
  );

  it("asks again when a charge's allocations change, and names every order", async () => {
    const f = await fixture();
    const { run, asked, states } = sweeper("financialTransaction", f.charge.id);
    const [single] = await run();
    await f.link(f.sibling.id, 20);
    // The orders changed after the question was read, but before it was sent.
    await expect(produceFieldAnswer(ctx.db, asked[0]!, null)).rejects.toThrow(
      /changed after Cubby read it/,
    );
    expect(
      await readFieldGuess(ctx.db, "financialTransaction", f.charge.id, FIELD),
    ).toBeNull();
    const [split] = await run();
    expect(split?.inputHash).not.toBe(single?.inputHash);
    expect(states[1]).toContain("Synthetic shelf order");
    expect(states[1]).toContain("Synthetic sibling order");
    // Undoing the split restores the first question and its stored answer.
    await rejectPurchaseEventWhere(
      ctx.db,
      "FinancialTransactionAllocation",
      eq(
        financialTransactionAllocation.purchaseId,
        parseEntityId("purchase", f.sibling.id),
      ),
    );
    expect(await run()).toMatchObject([{ inputHash: single?.inputHash }]);
    expect(states).toHaveLength(2);
  });

  it("asks again after a rename, but not after an edit the model never sees", async () => {
    const f = await fixture();
    const { run, states } = sweeper("purchase", f.purchase.id);
    const [first] = await run();
    await getDb(ctx.db)
      .update(vendor)
      .set({ notes: "Synthetic unrelated note" })
      .where(eq(vendor.id, f.seller.id));
    expect(await run()).toMatchObject([{ inputHash: first?.inputHash }]);
    expect(states).toHaveLength(1);
    await getDb(ctx.db)
      .update(vendor)
      .set({ name: "Synthetic restaurant" })
      .where(eq(vendor.id, f.seller.id));
    const [renamed] = await run();
    expect(renamed?.inputHash).not.toBe(first?.inputHash);
    expect(states[1]).toContain("Synthetic restaurant");
  });

  it("does not ask about a charge a reviewed reimbursement already decides", async () => {
    const f = await fixture();
    await insertWithShortcode(ctx.db, "expense", {
      name: "Synthetic reimbursed booking",
      lineKind: "principal",
      cost: -1000n,
      date: "2026-09-01",
      costType: "materials",
      trade: "other",
      economicRole: "reimbursement",
      lineBasis: "allocation",
      bookingTransactionCode: f.charge.shortcode,
    });
    const { run, states } = sweeper("financialTransaction", f.charge.id);
    expect(await run()).toMatchObject([
      {
        result: "skipped",
        inputHash: null,
        reason: expect.stringMatching(/reimbursement/),
      },
    ]);
    expect(states).toEqual([]);
  });

  it.each(["purchase", "financialTransaction"] as const)(
    "leaves %s research and direct field actions closed",
    async (entity) => {
      const f = await fixture();
      const id = (entity === "purchase" ? f.purchase : f.charge).shortcode;
      await expect(
        readResearchBasis(ctx.db, { entity, id, field: FIELD }),
      ).rejects.toThrow(/does not fill/);
      for (const action of ["keep", "clear", "release"] as const)
        await expect(
          applyDirectFieldAuthorityAction(
            ctx.db,
            ctx.actor,
            { entity, id, field: FIELD, action },
            vi.fn(),
          ),
        ).rejects.toThrow(/not a suggested field/);
    },
  );
});

// Failure modes: a seller edit refills every line of its orders, and each job
// rereads its own shortcode and past values; reading fewer facts changes the
// question, hides a removed record, or misses an edit.
describe("expense fills after a bulk seller edit", () => {
  const ctx = withTestDb();
  const fields = ["spendingCategoryId"];

  async function fixture() {
    const category = await insertWithShortcode(ctx.db, "spendingCategory", {
      name: "Synthetic goods",
    });
    const seller = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic shop",
    });
    const order = await insertWithShortcode(ctx.db, "purchase", {
      vendorId: seller.id,
      date: "2026-09-01",
    });
    const line = await insertWithShortcode(ctx.db, "expense", {
      name: "Synthetic item",
      purchaseId: order.id,
      date: "2026-09-01",
      cost: 1000n,
      costType: "materials",
      trade: "other",
      lineKind: "principal",
    });
    const produce = vi.fn(async () => ({
      proposal: {
        value: category.id,
        label: null,
        confidence: 0.99,
        runnerUp: null,
      },
      outcome: "pick",
    }));
    const fill = () =>
      runFieldFillJob(
        ctx.db,
        { entity: "expense", recordId: line.id, fields },
        { produce },
      );
    return { category, seller, line, produce, fill };
  }

  it("reuses an answer within budget until the evidence or its holder changes", async () => {
    const f = await fixture();
    const [first] = await expectStatementBudget(f.fill, {
      statements: 14,
      parameters: 30,
    });
    expect(first).toMatchObject({ result: "review" });
    expect(
      await expectStatementBudget(f.fill, { statements: 10, parameters: 30 }),
    ).toEqual([first]);
    expect(f.produce).toHaveBeenCalledTimes(1);

    await getDb(ctx.db)
      .update(vendor)
      .set({ name: "Synthetic renamed shop" })
      .where(eq(vendor.id, f.seller.id));
    const [renamed] = await f.fill();
    expect(renamed).toMatchObject({ result: "review" });
    expect(renamed?.inputHash).not.toBe(first?.inputHash);
    expect(f.produce).toHaveBeenCalledTimes(2);

    await getDb(ctx.db)
      .update(expense)
      .set({ spendingCategoryId: f.category.id })
      .where(eq(expense.id, f.line.id));
    expect(await f.fill()).toEqual([
      {
        field: "spendingCategoryId",
        inputHash: renamed?.inputHash,
        result: "kept",
        reason: "A person holds this value",
      },
    ]);
    expect(f.produce).toHaveBeenCalledTimes(2);
  });

  it("reads the same evidence, and the same refusal, as a read by code", async () => {
    const { line } = await fixture();
    const record = { id: line.id, code: line.shortcode };
    const byRecord = () =>
      savedRecordContext(ctx.db, "expense", record, fields);
    const byCode = () =>
      savedSuggestionContext(ctx.db, "expense", line.shortcode, fields);
    expect(JSON.stringify(await byRecord())).toBe(
      JSON.stringify(await byCode()),
    );
    // Removed after the job read its row.
    await getDb(ctx.db)
      .update(expense)
      .set({ deletedAt: new Date() })
      .where(eq(expense.id, line.id));
    const refusal = await byCode().catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(Error);
    await expect(byRecord()).rejects.toEqual(refusal);
  });
});
