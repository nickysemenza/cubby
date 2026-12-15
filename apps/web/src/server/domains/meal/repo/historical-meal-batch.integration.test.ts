import { diaryLogInput } from "@cubby/schemas/diary";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { count, eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import {
  historicalMealBatchInput,
  historicalMealBatchOut,
} from "~/contracts/historical-meal.schemas";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { getDb, withTransaction } from "~/server/db/helpers/core";
import {
  meal,
  mealFoodEntry,
  mealRecipePortion,
  mealSourceReceipt,
} from "~/server/db/schema";
import { logDiaryFoodsTx } from "~/server/domains/diary/repo/move";
import { entityKernelContextSchema } from "~/server/entity-kernel/adapter";
import { createMcpServer } from "~/server/mcp/server";
import {
  callMcpTool,
  kernelRequestContext,
} from "~/server/testing/mcp-test-utils";
import {
  createProductFixture,
  createRecipeFixture,
  makeProductInput,
  makeRecipeInput,
} from "~/server/testing/repo.fixtures";
import { createTestRequestContext } from "~/server/testing/request-context";

import { removeMealFood, saveMealFood } from "./food";
import { historicalMealBatch } from "./historical-meal-batch";

describe("historical Meal batches", () => {
  const ctx = withTestDb("mcp");
  const date = "2026-01-19";
  const source = "fixture-diary";
  const seedMember = async (name: string) =>
    parseShortcodeFor(
      "ledgerParty",
      (
        await insertFieldsFixture(ctx.db, "ledgerParty", {
          kind: "member",
          name,
        })
      ).shortcode,
    );
  const manual = (rowKey: string) => ({
    rowKey,
    evidence: {
      label: "Fixture toast",
      sourceTime: "07:31:00",
      nutrients: { kcal: 66, fat: 0 },
      evidence: "fixture export, January",
    },
    food: {
      sourceKind: "manual" as const,
      amount: { value: 1, unit: "slice" },
    },
  });
  const batch = (
    memberId: Awaited<ReturnType<typeof seedMember>>,
    rows: unknown[],
    slot = {},
  ) =>
    historicalMealBatchInput.parse({
      memberId,
      source,
      slots: [{ date, mealType: "breakfast", rows, ...slot }],
    });
  const run = (input: ReturnType<typeof batch>, token?: string) =>
    historicalMealBatch(ctx.db, ctx.actor, input, token);
  const tableRows = () => getDb(ctx.db).select().from(mealSourceReceipt);

  it("previews and applies through MCP, coalesces identical servings, and reads their evidence from daily intake", async () => {
    const memberId = await seedMember("Historical eater");
    const recipe = await createRecipeFixture(
      ctx.db,
      makeRecipeInput({ name: "Fixture soup" }),
      ctx.actor,
    );
    const recipeRow = {
      rowKey: "soup-1",
      evidence: {
        ...manual("soup-1").evidence,
        label: "Source soup",
        sourceTime: "2026-01-19T07:40:00-08:00",
      },
      food: {
        sourceKind: "recipe",
        recipeId: recipe.id,
        amount: { value: 1, unit: "serving" },
      },
    };
    const input = batch(memberId, [
      manual("toast-1"),
      manual("toast-2"),
      recipeRow,
      { ...recipeRow, rowKey: "soup-2" },
    ]);
    const kernel = entityKernelContextSchema.parse(
      createTestRequestContext(ctx.db, { auth: { userId: ctx.actor.userId } }),
    );
    const call = async (
      tool: "nutrition" | "nutrition_read",
      action: string,
      input: Record<string, unknown>,
    ) => {
      const result = await callMcpTool(
        createMcpServer(),
        tool,
        { action, input },
        kernelRequestContext(kernel),
        { entityKernel: kernel },
      );
      if (result.isError) throw new Error(JSON.stringify(result));
      return result.structuredContent;
    };

    const beforeMeals = await getDb(ctx.db)
      .select({ count: count() })
      .from(meal);
    const preview = historicalMealBatchOut.parse(
      await call("nutrition_read", "preview_historical_batch", input),
    );
    expect(preview.slots[0]?.rows.map((row) => row.status)).toEqual(
      Array(4).fill("ready"),
    );
    expect(await tableRows()).toHaveLength(0);
    expect(await getDb(ctx.db).select({ count: count() }).from(meal)).toEqual(
      beforeMeals,
    );
    const apply = { ...input, previewToken: preview.previewToken };
    const applied = historicalMealBatchOut.parse(
      await call("nutrition", "apply_historical_batch", apply),
    );
    expect(new Set(applied.slots[0]?.rows.map((row) => row.mealId))).toEqual(
      new Set([applied.slots[0]?.targetMealId]),
    );
    expect(applied.slots[0]?.rows.map((row) => row.status)).toEqual(
      Array(4).fill("applied"),
    );
    const retry = await run(input, preview.previewToken);
    expect(retry.slots[0]?.rows.map((row) => row.status)).toEqual(
      Array(4).fill("already_applied"),
    );
    expect(await tableRows()).toHaveLength(4);
    const portions = await getDb(ctx.db).select().from(mealRecipePortion);
    expect(portions).toHaveLength(2);
    expect(new Set(portions.map((portion) => portion.mealRecipeId)).size).toBe(
      2,
    );
    expect(portions[0]?.confirmedAt?.toISOString()).toBe(
      "2026-01-19T15:40:00.000Z",
    );
    const daily = await call("nutrition_read", "daily_intake", {
      date,
      partyId: memberId,
      includeFoods: true,
    });
    expect(daily).toMatchObject({
      meals: [
        {
          foods: expect.arrayContaining([
            expect.objectContaining({
              intakeState: "logged",
              provenance: {
                source,
                rowKey: "toast-1",
                ...manual("toast-1").evidence,
              },
            }),
            expect.objectContaining({
              intakeState: "logged",
              sourceKind: "recipe",
              provenance: { source, rowKey: "soup-2", ...recipeRow.evidence },
            }),
          ]),
        },
      ],
    });
  }, 90_000);

  it("blocks changed input, edited entries, deleted entries, and key reuse within one member", async () => {
    const memberId = await seedMember("Retry eater");
    const input = batch(memberId, [manual("stable")]);
    const preview = await run(input);
    const applied = await run(input, preview.previewToken);
    const mealId = applied.slots[0]!.targetMealId!;
    const changed = batch(memberId, [
      {
        ...manual("stable"),
        evidence: { ...manual("stable").evidence, nutrients: { kcal: 67 } },
      },
    ]);
    expect((await run(changed)).slots[0]?.rows[0]?.status).toBe(
      "changed_source",
    );
    const [receipt] = await tableRows();
    await saveMealFood(
      ctx.db,
      {
        id: receipt!.foodId!,
        mealId,
        ledgerPartyId: memberId,
        sourceKind: "manual",
        name: "Edited fixture toast",
        nutrients: { kcal: 67 },
        isEstimate: false,
      },
      ctx.actor,
    );
    expect(
      (await run(input, preview.previewToken)).slots[0]?.rows[0]?.status,
    ).toBe("changed_entry");
    await removeMealFood(ctx.db, { id: receipt!.foodId!, mealId }, ctx.actor);
    expect(
      (await run(input, preview.previewToken)).slots[0]?.rows[0]?.status,
    ).toBe("deleted_entry");
    const other = await seedMember("Other eater");
    expect(
      (await run(batch(other, [manual("stable")]))).slots[0]?.rows[0]?.status,
    ).toBe("overlap");
    expect(() => batch(memberId, [manual("repeat"), manual("repeat")])).toThrow(
      /unique/u,
    );
  });

  it("resolves exact external IDs and appends a reviewed new row to the prior source meal", async () => {
    const memberId = await seedMember("Catalog eater");
    const identifier = {
      source: "gtin",
      kind: "gtin_14" as const,
      externalId: "02900000000018",
    };
    const product = await createProductFixture(
      ctx.db,
      makeProductInput({
        name: "Fixture granola",
        externalIds: [identifier],
      }),
      ctx.actor,
    );
    const row = {
      ...manual("granola"),
      food: {
        sourceKind: "productExternalId",
        identifier,
        amount: { value: 10, unit: "g" },
      },
    };
    const invalid = batch(memberId, [
      row,
      {
        ...row,
        rowKey: "unknown",
        food: {
          ...row.food,
          identifier: { ...identifier, externalId: "02900000000025" },
        },
      },
    ]);
    const invalidPreview = await run(invalid);
    expect(invalidPreview.slots[0]?.rows.map((row) => row.status)).toEqual([
      "ready",
      "invalid_reference",
    ]);
    expect((await run(invalid, invalidPreview.previewToken)).outcome).toBe(
      "blocked",
    );
    expect(await tableRows()).toHaveLength(0);
    const input = batch(memberId, [row]);
    const preview = await run(input);
    expect(preview.slots[0]?.rows[0]?.reference).toEqual({
      sourceKind: "product",
      id: product.id,
      name: "Fixture granola",
    });
    const applied = await run(input, preview.previewToken);
    const originalMeal = applied.slots[0]!.targetMealId;
    const append = batch(memberId, [{ ...manual("extra-1"), decision: "add" }]);
    const appendPreview = await run(append);
    expect(appendPreview.slots[0]?.targetMealId).toBe(originalMeal);
    expect(
      (await run(append, appendPreview.previewToken)).slots[0]?.targetMealId,
    ).toBe(originalMeal);
    expect((await tableRows()).map((receipt) => receipt.mealId)).toEqual(
      Array(2).fill((await tableRows())[0]?.mealId),
    );
  });

  it("serializes a concurrent Diary log and a historical apply into one empty slot", async () => {
    const memberId = await seedMember("Concurrent eater");
    const input = batch(memberId, [manual("historical")]);
    const preview = await run(input);
    const current = diaryLogInput.parse({
      date,
      mealType: "breakfast",
      entries: [
        {
          ledgerPartyId: memberId,
          sourceKind: "manual",
          name: "Fixture cereal",
          nutrients: { kcal: 110 },
          amount: null,
          isEstimate: false,
        },
      ],
    });
    const [history, logged] = await Promise.all([
      run(input, preview.previewToken),
      withTransaction(ctx.db, (tx) => logDiaryFoodsTx(tx, current, ctx.actor)),
    ]);
    // When Diary wins, the import must return for review. When the import
    // wins, the Diary log must append to its meal.
    expect(["applied", "blocked"]).toContain(history.outcome);
    const db = getDb(ctx.db);
    const meals = await db
      .select({ shortcode: meal.shortcode })
      .from(meal)
      .where(eq(meal.date, date));
    expect(meals).toEqual([{ shortcode: logged.mealId }]);
    expect(await tableRows()).toHaveLength(
      history.outcome === "applied" ? 1 : 0,
    );
    expect(
      await db.select({ id: mealFoodEntry.id }).from(mealFoodEntry),
    ).toHaveLength(history.outcome === "applied" ? 2 : 1);
    if (history.outcome === "blocked")
      expect(history.slots[0]?.rows[0]?.status).toBe("overlap");
  });

  it("requires review for overlap and rejects a stale preview without touching plans or other eaters", async () => {
    const memberId = await seedMember("Shared slot eater");
    const other = await seedMember("Other slot eater");
    const input = batch(memberId, [manual("new-row")]);
    const before = await run(input);
    const planned = await insertFieldsFixture(ctx.db, "meal", {
      date,
      mealType: "breakfast",
      name: "Fixture plan",
    });
    const mealId = parseShortcodeFor("meal", planned.shortcode);
    await saveMealFood(
      ctx.db,
      {
        mealId,
        ledgerPartyId: other,
        sourceKind: "manual",
        name: "Fixture shared plan",
        nutrients: { kcal: 1 },
        isEstimate: false,
        intakeIntent: "planned",
      },
      ctx.actor,
    );
    const overlap = await run(input, before.previewToken);
    expect(overlap).toMatchObject({
      outcome: "blocked",
      slots: [
        {
          existing: [
            {
              mealId,
              canAppend: false,
              hasOtherEaters: true,
              hasPlansOrSharedPreparation: true,
            },
          ],
          rows: [{ status: "overlap" }],
        },
      ],
    });
    const add = { ...manual("new-row"), decision: "add" };
    const unsafeTarget = await run(
      batch(memberId, [add], { targetMealId: mealId }),
    );
    expect(unsafeTarget.slots[0]?.rows[0]?.status).toBe("ineligible_meal");
    const authorized = batch(memberId, [add]);
    const reviewed = await run(authorized);
    const [entry] = await getDb(ctx.db)
      .select()
      .from(mealFoodEntry)
      .where(eq(mealFoodEntry.mealId, planned.id));
    await saveMealFood(
      ctx.db,
      {
        id: entry!.id,
        mealId,
        ledgerPartyId: other,
        sourceKind: "manual",
        name: "Fixture revised plan",
        nutrients: { kcal: 9 },
        isEstimate: false,
        intakeIntent: "planned",
      },
      ctx.actor,
    );
    expect((await run(authorized, reviewed.previewToken)).outcome).toBe(
      "stale_preview",
    );
    expect(await tableRows()).toHaveLength(0);
    const refreshed = await run(authorized);
    expect(
      (await run(authorized, refreshed.previewToken)).slots[0]?.targetMealId,
    ).not.toBe(mealId);
    expect(
      await getDb(ctx.db)
        .select()
        .from(mealFoodEntry)
        .where(eq(mealFoodEntry.mealId, planned.id)),
    ).toMatchObject([
      { id: entry!.id, intakeIntent: "planned", nutrients: { kcal: 9 } },
    ]);
  });
});
