import { eq, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it, vi } from "vite-plus/test";

import { GatewayProviderStopError } from "~/server/ai/gateway-egress-client";
import { getDb } from "~/server/db/helpers/core";
import { auditLog, product } from "~/server/db/schema";
import { decision } from "~/server/db/tables/field-provenance";
import { entityKernelContextSchema } from "~/server/entity-kernel/adapter";
import { executeEntity } from "~/server/entity-kernel/execute";
import { encodeAuditCursor } from "~/server/generic/audit-log/repo/audit-log";
import { systemPrincipal } from "~/server/http/authenticate";
import { requireActor } from "~/server/http/request-context";
import { createOperationDispatch } from "~/server/operation-runtime/operation-dispatch.server";
import { createTestRequestContext } from "~/server/testing/request-context";

import { insertFieldsFixture, setFieldsFixture } from "./fields.fixtures";
import { runFieldFillJob } from "./fill-job";
import { prepareSavedFields } from "./prepare";
import { prepareFieldQuestions } from "./produce";
import { assignmentsInForce, settleFieldEdits } from "./repo/field-decisions";
import { describeFieldOrigin, readFieldGuess } from "./repo/field-origin";
import { fieldsPlanOf } from "./repo/plan";
import { fieldPrecedents, renderFieldPrecedents } from "./repo/precedents";
import { FIELDS_SCOPE, recordScopeKey } from "./repo/provenance-keys";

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
      "gemini-decision-2",
      "classifier:gpt-6-luna",
      "gemini-decision-2",
      "classifier:gpt-6-luna",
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
    expect(calls).toBe(1);
    expect(await origin()).toMatchObject({
      holder: "person",
      guess: { value: predicted.shortcode },
    });
    await insertFieldsFixture(ctx.db, "productCategory", {
      name: "Synthetic rainwear",
    });
    expect(await origin()).toMatchObject({ holder: "person", guess: null });
    expect((await run())[0]?.inputHash).not.toBe(first?.inputHash);
    expect(calls).toBe(2);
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
