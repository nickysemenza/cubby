import { mealFoodEntryId, parseShortcodeFor } from "@cubby/schemas/identifiers";
import { testShortcode } from "@cubby/schemas/testing";
import { and, eq, isNull } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";
import { z } from "zod";

import { moveDiaryEntryTx } from "~/domains/diary/server/repo/move";
import { duplicateMeal } from "~/domains/meal/server/repo/copy";
import { saveMealFood } from "~/domains/meal/server/repo/food";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { getDb, withTransaction } from "~/server/db/helpers/core";
import { insertAndReturn } from "~/server/db/helpers/crud";
import {
  meal,
  mealFoodEntry,
  mealRecipe,
  mealRecipePortion,
  product,
  productUnitMappings,
} from "~/server/db/schema";
import { entityKernelContextSchema } from "~/server/entity-kernel/adapter";
import { createMcpServer } from "~/server/mcp/server";
import {
  callMcpTool,
  kernelRequestContext,
} from "~/server/testing/mcp-test-utils";
import { createTestRequestContext } from "~/server/testing/request-context";

const DAY = "2024-03-05";
const grams = (value: number) => ({ value, unit: "g" });
const rowOut = z.looseObject({
  entry: z.looseObject({ entryKind: z.string() }),
  name: z.string(),
  nutrition: z.record(z.string(), z.unknown()),
});
const dailyOut = z.looseObject({
  nutrition: z.record(z.string(), z.unknown()).nullable(),
  meals: z.array(z.looseObject({ foods: z.array(rowOut).optional() })),
});
const loggedOut = z.looseObject({
  mealId: z.string(),
  foods: z.array(z.looseObject({ index: z.number(), id: z.string() })),
  preparations: z.array(z.looseObject({ mealRecipeId: z.string() })),
});
const changeOut = z.looseObject({
  fingerprint: z.string(),
  rows: z.array(z.looseObject({})),
});
const rangeOut = z.looseObject({
  asOf: z.string(),
  items: z.array(rowOut.extend({ date: z.string() })),
  nextCursor: z.string().nullable(),
});

describe("diary entries over MCP", () => {
  const ctx = withTestDb("mcp");

  const call = async (tool: string, action: string, input: object) => {
    const context = entityKernelContextSchema.parse(
      createTestRequestContext(ctx.db, { auth: { userId: ctx.actor.userId } }),
    );
    return callMcpTool(
      createMcpServer(),
      tool,
      { action, input },
      kernelRequestContext(context),
      { entityKernel: context },
    );
  };
  const ok = async (tool: string, action: string, input: object) => {
    const result = await call(tool, action, input);
    expect(result.isError).not.toBe(true);
    return result.structuredContent;
  };
  const refused = async (tool: string, action: string, input: object) => {
    const result = await call(tool, action, input);
    expect(result.isError).toBe(true);
    return JSON.stringify(result.content);
  };

  async function setup() {
    const party = async (name: string) => {
      const row = await insertFieldsFixture(ctx.db, "ledgerParty", {
        name,
        kind: "member",
      });
      return {
        id: row.id,
        code: parseShortcodeFor("ledgerParty", row.shortcode),
      };
    };
    const first = await party("First synthetic eater");
    const second = await party("Second synthetic eater");
    const bar = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic oat bar",
      labelNutrition: {
        servingGrams: 50,
        nutrients: { kcal: 200, protein: 0 },
        source: null,
      },
    });
    const dish = await insertFieldsFixture(ctx.db, "recipe", {
      name: "Synthetic stew",
      servings: 3,
      yield: { value: 900, unit: "g" },
    });
    const cooked = await insertFieldsFixture(ctx.db, "meal", {
      date: "2024-03-04",
      mealType: "dinner",
    });
    const batch = await insertAndReturn(ctx.db, mealRecipe, {
      mealId: cooked.id,
      recipeId: dish.id,
      actualYieldGrams: 600,
    });
    return {
      first,
      second,
      bar,
      barCode: parseShortcodeFor("product", bar.shortcode),
      recipeCode: parseShortcodeFor("recipe", dish.shortcode),
      cookedCode: parseShortcodeFor("meal", cooked.shortcode),
      batch,
    };
  }
  const manual = (ledgerPartyId: string, extra: object = {}) => ({
    ledgerPartyId,
    sourceKind: "manual",
    name: "Oat bar, guessed",
    nutrients: { kcal: 180, fiber: 3 },
    ...extra,
  });
  const log = async (input: object) =>
    loggedOut.parse(
      await ok("nutrition", "log_meal", {
        idempotencyKey: crypto.randomUUID(),
        date: DAY,
        mealType: "lunch",
        ...input,
      }),
    );
  const liveFoods = () =>
    getDb(ctx.db)
      .select()
      .from(mealFoodEntry)
      .where(isNull(mealFoodEntry.deletedAt));
  const stored = async (id: string) => {
    const [row] = await getDb(ctx.db)
      .select()
      .from(mealFoodEntry)
      .where(eq(mealFoodEntry.id, mealFoodEntryId.parse(id)));
    return row!;
  };
  const day = async (partyId: string, date = DAY) =>
    dailyOut.parse(
      await ok("nutrition_read", "daily_intake", {
        date,
        partyId,
        includeFoods: true,
      }),
    );
  const preview = async (change: object) =>
    changeOut.parse(
      await ok("nutrition_read", "preview_entry_change", { change }),
    );

  it("refuses a manual edit after another writer changed the entry", async () => {
    const world = await setup();
    const entry = manual(world.first.code);
    const { foods, mealId } = await log({ foods: [entry] });
    const id = foods[0]!.id;
    const expectedRevision = (await stored(id)).updatedAt.toISOString();
    const edit = { ...entry, id, mealId, expectedRevision };
    await ok("nutrition", "save_food", { ...edit, name: "Corrected bar" });
    expect(await refused("nutrition", "save_food", edit)).toContain(
      "RECORD_WORK_STALE",
    );
    expect((await stored(id)).name).toBe("Corrected bar");
  });

  it("logs foods and portions on one meal and returns their ids everywhere", async () => {
    const world = await setup();
    const logged = await log({
      foods: [
        {
          ledgerPartyId: world.second.code,
          sourceKind: "product",
          productId: world.barCode,
          amount: grams(50),
        },
        manual(world.first.code, {
          evidence: {
            name: "oat bar thing",
            serving: { value: 1, unit: "bar" },
            localTime: "12:15",
            estimate: { method: "eyeballed" },
          },
        }),
      ],
      preparations: [
        {
          mode: "existingPreparation",
          mealRecipeId: world.batch.id,
          portions: [{ ledgerPartyId: world.first.code, amount: grams(150) }],
        },
        {
          mode: "newBatch",
          recipeId: world.recipeCode,
          portions: [{ ledgerPartyId: world.second.code, amount: grams(80) }],
        },
      ],
    });
    expect(logged).toMatchObject({
      createdMeal: true,
      foods: [
        { index: 0, ledgerPartyId: world.second.code },
        { index: 1, ledgerPartyId: world.first.code },
      ],
      preparations: [
        { index: 0, mealRecipeId: world.batch.id, createdBatch: false },
        { index: 1, createdBatch: true },
      ],
    });
    expect(await stored(logged.foods[0]!.id)).toMatchObject({
      sourceKind: "product",
      ledgerPartyId: world.second.id,
    });
    expect(
      await getDb(ctx.db).select().from(meal).where(eq(meal.date, DAY)),
    ).toHaveLength(1);

    const detail = JSON.stringify(
      await ok("entity_read", "get", {
        entity: "meal",
        id: logged.mealId,
        resultDetail: "full",
      }),
    );
    const list = JSON.stringify(
      await ok("entity_read", "list", {
        entity: "meal",
        filters: { ids: [logged.mealId] },
        resultDetail: "full",
      }),
    );
    for (const text of [detail, list]) {
      for (const food of logged.foods) expect(text).toContain(food.id);
      expect(text).toContain(logged.preparations[1]!.mealRecipeId);
      // Internal keys of shortcode entities stay private.
      expect(text).not.toContain(world.first.id);
      expect(text).not.toContain(world.bar.id);
    }

    const foods = (await day(world.first.code)).meals[0]!.foods!;
    expect(foods).toHaveLength(2);
    expect(foods).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          entry: {
            entryKind: "food",
            mealId: logged.mealId,
            id: logged.foods[1]!.id,
          },
          sourceKind: "manual",
          intakeSource: "explicit",
          nutritionProvenance: expect.objectContaining({ source: "manual" }),
          evidence: expect.objectContaining({
            localTime: "12:15",
            serving: { value: 1, unit: "bar" },
          }),
          // Unknown stays null; only a recorded 0 reads as zero.
          nutrition: expect.objectContaining({ kcal: 180, protein: null }),
        }),
        expect.objectContaining({
          entry: {
            entryKind: "recipePortion",
            mealRecipeId: world.batch.id,
            mealId: logged.mealId,
            ledgerPartyId: world.first.code,
          },
          recipeId: world.recipeCode,
          sourceMealId: world.cookedCode,
        }),
      ]),
    );
    expect((await day(world.second.code)).nutrition).toMatchObject({
      protein: expect.anything(),
    });
  });

  it("writes nothing when any part of a logged meal is invalid", async () => {
    const world = await setup();
    const missing = testShortcode("ledgerParty", "PTY-8XXX");
    const base = {
      idempotencyKey: "synthetic-event",
      date: DAY,
      mealType: "lunch",
      foods: [manual(world.first.code)],
    };
    await refused("nutrition", "log_meal", {
      ...base,
      preparations: [
        {
          mode: "existingPreparation",
          mealRecipeId: world.batch.id,
          // More than the batch holds, found only after the foods inserted.
          portions: [{ ledgerPartyId: world.first.code, amount: grams(9999) }],
        },
      ],
    });
    await refused("nutrition", "log_meal", {
      ...base,
      foods: [manual(world.first.code), manual(missing)],
    });
    const { idempotencyKey: _key, ...keyless } = base;
    await refused("nutrition", "log_meal", keyless);
    expect(await liveFoods()).toHaveLength(0);
    expect(await getDb(ctx.db).select().from(mealRecipePortion)).toHaveLength(
      0,
    );
    expect(
      await getDb(ctx.db).select().from(meal).where(eq(meal.date, DAY)),
    ).toHaveLength(0);
  });

  it("keeps evidence through edits and moves, and drops its time on a repeat", async () => {
    const world = await setup();
    const evidence = {
      name: "oat bar thing",
      serving: { value: 1, unit: "bar" },
      grams: 48,
      localTime: "12:15",
      estimate: { method: "photo" as const, note: "half hidden" },
    };
    const logged = await log({
      foods: [
        manual(world.first.code, {
          evidence,
          amount: grams(48),
          isEstimate: true,
        }),
      ],
    });
    const id = logged.foods[0]!.id;
    const row = await stored(id);
    await saveMealFood(
      ctx.db,
      {
        id: row.id,
        mealId: parseShortcodeFor("meal", logged.mealId),
        ledgerPartyId: world.first.code,
        sourceKind: "manual",
        name: "Oat bar, corrected",
        nutrients: { kcal: 190 },
      },
      ctx.actor,
    );
    const original = { ...evidence, nutrients: { kcal: 180, fiber: 3 } };
    expect(await stored(id)).toMatchObject({
      evidence: original,
      isEstimate: true,
      amountValue: 48,
      amountUnit: "g",
    });

    await withTransaction(ctx.db, (tx) =>
      moveDiaryEntryTx(
        tx,
        {
          entry: {
            entryKind: "food",
            mealId: parseShortcodeFor("meal", logged.mealId),
            id: row.id,
          },
          date: "2024-03-06",
          mealType: "dinner",
        },
        ctx.actor,
      ),
    );
    const moved = await stored(id);
    expect(moved.evidence).toEqual(original);

    await duplicateMeal(ctx.db, ctx.actor, moved.mealId, "2024-03-09");
    const copied = (await liveFoods()).find((food) => food.id !== id)!;
    const { localTime: _time, ...repeated } = original;
    expect(copied.evidence).toEqual(repeated);
    // A copy is a plan, even of food that was logged as eaten.
    expect(moved.intakeIntent).toBe("logged");
    expect(copied).toMatchObject({
      intakeIntent: "planned",
      intakeUpdatedAt: null,
    });
  });

  it("relinks reviewed entries, keeps the original, and refuses a stale review", async () => {
    const world = await setup();
    const logged = await log({
      foods: [
        manual(world.first.code, { amount: { value: 1, unit: "bar" } }),
        manual(world.first.code),
      ],
    });
    const [barred, bare] = logged.foods.map((food) => food.id);
    const target = { kind: "product", productId: world.barCode };
    const blocked = await preview({
      kind: "relink",
      target,
      entries: [{ id: barred }, { id: bare }],
    });
    // Evidence or the entry's own unit never becomes a conversion.
    expect(blocked).toMatchObject({
      canApply: false,
      rows: [
        {
          blocked: null,
          warnings: ["amount_not_convertible", "nutrition_unknown"],
          becomesUnknown: expect.arrayContaining(["kcal", "fiber"]),
        },
        { blocked: "amount_missing" },
      ],
    });
    const change = {
      kind: "relink",
      target,
      entries: [{ id: barred, amount: grams(50) }],
    };
    const stale = await preview(change);
    expect(stale).toMatchObject({
      canApply: true,
      rows: [
        {
          before: { nutrition: { kcal: 180, protein: null } },
          after: { nutrition: { kcal: 200, protein: 0 } },
          becomesUnknown: ["fiber"],
        },
      ],
      impact: [
        {
          date: DAY,
          actual: { before: { kcal: 360 }, after: { kcal: 380 } },
        },
      ],
    });
    expect((await preview(change)).fingerprint).toBe(stale.fingerprint);

    const apply = (fingerprint: string) =>
      ({ change, expectedFingerprint: fingerprint }) as const;
    // A new conversion is drift even though 50 g computes the same.
    await getDb(ctx.db).insert(productUnitMappings).values({
      productId: world.bar.id,
      aValue: 1,
      aUnit: "bar",
      bValue: 45,
      bUnit: "g",
    });
    expect(
      await refused(
        "nutrition",
        "apply_entry_change",
        apply(stale.fingerprint),
      ),
    ).toMatch(/changed since the preview/);
    expect(await stored(barred!)).toMatchObject({ sourceKind: "manual" });

    const mapped = await preview(change);
    await getDb(ctx.db)
      .update(mealFoodEntry)
      .set({ intakeIntent: "skipped" })
      .where(eq(mealFoodEntry.id, (await stored(barred!)).id));
    expect(
      await refused(
        "nutrition",
        "apply_entry_change",
        apply(mapped.fingerprint),
      ),
    ).toMatch(/changed since the preview/);
    await getDb(ctx.db)
      .update(mealFoodEntry)
      .set({ intakeIntent: "logged" })
      .where(eq(mealFoodEntry.id, (await stored(barred!)).id));

    const fresh = await preview(change);
    expect(
      await ok("nutrition", "apply_entry_change", apply(fresh.fingerprint)),
    ).toMatchObject({
      affectedMealIds: [logged.mealId],
      impact: [{ actual: { before: { kcal: 360 }, after: { kcal: 380 } } }],
    });
    expect(await stored(barred!)).toMatchObject({
      sourceKind: "product",
      productId: world.bar.id,
      name: null,
      nutrients: null,
      amountValue: 50,
      evidence: {
        name: "Oat bar, guessed",
        serving: { value: 1, unit: "bar" },
        nutrients: { kcal: 180, fiber: 3 },
      },
    });

    // Linked history follows a later catalog correction with no rewrite.
    await getDb(ctx.db)
      .update(product)
      .set({
        labelNutrition: {
          servingGrams: 50,
          nutrients: { kcal: 250 },
          source: null,
        },
      })
      .where(eq(product.id, world.bar.id));
    expect((await day(world.first.code)).nutrition).toMatchObject({
      kcal: 430,
    });
  });

  it("removes only the reviewed duplicates of one eater and day", async () => {
    const world = await setup();
    const logged = await log({
      foods: [
        manual(world.first.code),
        manual(world.first.code),
        manual(world.second.code),
      ],
      preparations: [
        {
          mode: "existingPreparation",
          mealRecipeId: world.batch.id,
          portions: [{ ledgerPartyId: world.first.code, amount: grams(150) }],
        },
      ],
    });
    const food = (index: number) => ({
      entryKind: "food",
      mealId: logged.mealId,
      id: logged.foods[index]!.id,
    });
    await refused("nutrition_read", "preview_entry_change", {
      change: { kind: "resolveDuplicates", keep: food(0), remove: [food(2)] },
    });
    const change = {
      kind: "resolveDuplicates",
      keep: food(0),
      remove: [
        food(1),
        {
          entryKind: "recipePortion",
          mealRecipeId: world.batch.id,
          mealId: logged.mealId,
          ledgerPartyId: world.first.code,
        },
      ],
    };
    const reviewed = await preview(change);
    expect(reviewed).toMatchObject({
      rows: [
        { action: "keep" },
        { action: "remove", after: null },
        { action: "remove", after: null },
      ],
      impact: [{ actual: { after: { kcal: 180 } } }],
    });
    const input = { change, expectedFingerprint: reviewed.fingerprint };
    expect(await ok("nutrition", "apply_entry_change", input)).toMatchObject({
      affectedMealIds: expect.arrayContaining([
        logged.mealId,
        world.cookedCode,
      ]),
    });
    expect((await liveFoods()).map((row) => row.id).sort()).toEqual(
      [logged.foods[0]!.id, logged.foods[2]!.id].sort(),
    );
    expect(
      await getDb(ctx.db)
        .select()
        .from(mealRecipePortion)
        .where(
          and(
            eq(mealRecipePortion.mealRecipeId, world.batch.id),
            isNull(mealRecipePortion.deletedAt),
          ),
        ),
    ).toHaveLength(0);
    // The rows are gone, so the same review cannot apply twice.
    await refused("nutrition", "apply_entry_change", input);
    expect(await liveFoods()).toHaveLength(2);
  });

  it("replays a keyed multi-food log over MCP without duplicating intake", async () => {
    const world = await setup();
    const input = {
      idempotencyKey: crypto.randomUUID(),
      foods: Array.from({ length: 16 }, () => manual(world.first.code)),
    };
    const [first, replay] = await Promise.all([log(input), log(input)]);
    expect(replay).toEqual(first);
    expect(first.foods).toHaveLength(16);
    expect(await liveFoods()).toHaveLength(16);
    await refused("nutrition", "log_meal", {
      ...input,
      date: DAY,
      mealType: "lunch",
      foods: input.foods.slice(1),
    });
    expect(await liveFoods()).toHaveLength(16);
  });

  it("walks a range in stable pages at one instant", async () => {
    const world = await setup();
    const dates = ["2024-03-07", DAY, "2024-03-06"];
    for (const date of dates)
      await log({
        date,
        foods: [
          manual(world.first.code),
          manual(world.first.code),
          manual(world.second.code),
        ],
        preparations: [
          {
            mode: "existingPreparation",
            mealRecipeId: world.batch.id,
            portions: [{ ledgerPartyId: world.first.code, amount: grams(50) }],
          },
        ],
      });
    const range = { partyId: world.first.code, from: DAY, to: "2024-03-07" };
    const read = async (input: object) => {
      const data = JSON.stringify(
        await ok("nutrition_read", "intake_range", input),
      );
      return rangeOut.parse(JSON.parse(data));
    };
    const pages: z.output<typeof rangeOut>[] = [];
    let cursor: string | null = null;
    do {
      const page: z.output<typeof rangeOut> = await read({
        ...range,
        pageSize: 4,
        ...(cursor ? { cursor } : {}),
      });
      pages.push(page);
      cursor = page.nextCursor;
    } while (cursor);
    expect(pages.map((page) => page.items.length)).toEqual([4, 4, 1]);
    expect(new Set(pages.map((page) => page.asOf)).size).toBe(1);
    const items = pages.flatMap((page) => page.items);
    expect(items.map((item) => item.date)).toEqual(
      dates.toSorted().flatMap((date) => [date, date, date]),
    );
    expect(new Set(items.map((item) => JSON.stringify(item.entry))).size).toBe(
      9,
    );
    expect(
      (await read({ ...range, sourceKinds: ["recipe"] })).items.map(
        (item) => item.entry.entryKind,
      ),
    ).toEqual(["recipePortion", "recipePortion", "recipePortion"]);

    expect(
      await refused("nutrition_read", "intake_range", {
        ...range,
        partyId: world.second.code,
        cursor: pages[0]!.nextCursor,
      }),
    ).toMatch(/cursor/i);
    await refused("nutrition_read", "intake_range", {
      ...range,
      from: "2020-01-01",
    });
  });
});
