import { mealFoodEntryId, parseShortcodeFor } from "@cubby/schemas/identifiers";
import { and, eq, inArray, isNull } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { mergeIngredients } from "~/domains/ingredient/server/repo/merge";
import {
  deleteLedgerParties,
  mergeLedgerParties,
} from "~/domains/ledger-party/server/repo/ledger-party";
import {
  mergeProducts,
  previewMergeProducts,
} from "~/domains/product/server/repo/merge";
import { findOrCreateVendor } from "~/domains/vendor/server/repo/vendor";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import { insertAndReturn } from "~/server/db/helpers/crud";
import { notDeleted } from "~/server/db/helpers/predicates";
import { amountToColumns } from "~/server/db/helpers/transform";
import {
  coachingReplayState,
  ingredient,
  mealFoodEntry,
} from "~/server/db/schema";

import { saveMealFoods } from "./food";

describe("meal food entry lifecycle", () => {
  const ctx = withTestDb();

  const seedMeal = () =>
    insertWithShortcode(ctx.db, "meal", { date: "2026-09-14" });
  const seedParty = (name: string) =>
    insertWithShortcode(ctx.db, "ledgerParty", { name, kind: "member" });
  const seedProduct = async (name: string) =>
    insertWithShortcode(ctx.db, "product", {
      name,
      brandId: await findOrCreateVendor(ctx.db, "Lifecycle fixture"),
    });
  const seedIngredient = (name: string) =>
    insertWithShortcode(ctx.db, "ingredient", { name });
  const omitAmount = <T extends { amount?: unknown }>({
    amount: _amount,
    ...rest
  }: T) => rest;
  const seedProductEntry = async (args: {
    mealId: Awaited<ReturnType<typeof seedMeal>>["id"];
    ledgerPartyId: Awaited<ReturnType<typeof seedParty>>["id"];
    productId: Awaited<ReturnType<typeof seedProduct>>["id"];
    amount?: { value: number; unit: string };
  }) =>
    insertAndReturn(ctx.db, mealFoodEntry, {
      ...omitAmount(args),
      ...amountToColumns(args.amount ?? { value: 1, unit: "g" }),
      sourceKind: "product",
    });
  const seedIngredientEntry = async (args: {
    mealId: Awaited<ReturnType<typeof seedMeal>>["id"];
    ledgerPartyId: Awaited<ReturnType<typeof seedParty>>["id"];
    ingredientId: Awaited<ReturnType<typeof seedIngredient>>["id"];
    amount?: { value: number; unit: string };
  }) =>
    insertAndReturn(ctx.db, mealFoodEntry, {
      ...omitAmount(args),
      ...amountToColumns(args.amount ?? { value: 1, unit: "g" }),
      sourceKind: "ingredient",
    });

  it("rolls back an entire diary save when a later entry is invalid", async () => {
    const meal = await seedMeal();
    const party = await seedParty("Batch eater");
    const entry = {
      mealId: parseShortcodeFor("meal", meal.shortcode),
      ledgerPartyId: parseShortcodeFor("ledgerParty", party.shortcode),
      sourceKind: "manual" as const,
      name: "Toast",
      nutrients: { kcal: 80 },
      isEstimate: false,
    };
    const rows = () =>
      getDb(ctx.db)
        .select()
        .from(mealFoodEntry)
        .where(eq(mealFoodEntry.mealId, meal.id));
    await expect(
      saveMealFoods(
        ctx.db,
        [entry, { ...entry, id: mealFoodEntryId.parse(crypto.randomUUID()) }],
        ctx.actor,
      ),
    ).rejects.toThrow(/no longer available/);
    expect(await rows()).toHaveLength(0);
    expect(
      await saveMealFoods(
        ctx.db,
        [entry, { ...entry, name: "Bread" }],
        ctx.actor,
      ),
    ).toEqual({ saved: 2 });
    expect(await rows()).toHaveLength(2);
  });

  it("invalidates both replay snapshots when only the food's eater changes", async () => {
    const [meal, former, next, product] = await Promise.all([
      seedMeal(),
      seedParty("Former eater"),
      seedParty("Next eater"),
      seedProduct("Fixture cereal"),
    ]);
    const entry = await seedProductEntry({
      mealId: meal.id,
      ledgerPartyId: former.id,
      productId: product.id,
    });
    const db = getDb(ctx.db);
    await db.insert(coachingReplayState).values(
      [former, next].map(({ id }) => ({
        memberId: id,
        algorithmVersion: "fixture",
      })),
    );

    await saveMealFoods(
      ctx.db,
      [
        {
          id: entry.id,
          mealId: parseShortcodeFor("meal", meal.shortcode),
          ledgerPartyId: parseShortcodeFor("ledgerParty", next.shortcode),
          sourceKind: "product",
          productId: parseShortcodeFor("product", product.shortcode),
          amount: { value: 1, unit: "g" },
        },
      ],
      ctx.actor,
    );
    const dirty = await db
      .select()
      .from(coachingReplayState)
      .where(inArray(coachingReplayState.memberId, [former.id, next.id]));
    expect(
      new Map(dirty.map((row) => [row.memberId, row.earliestDirtyDate])),
    ).toEqual(
      new Map([
        [former.id, meal.date],
        [next.id, meal.date],
      ]),
    );
  });

  it("re-points live and removed ingredient entries during a hard-delete merge", async () => {
    const [meal, party, keep, lose] = await Promise.all([
      seedMeal(),
      seedParty("Ingredient merge eater"),
      seedIngredient("Ingredient keeper"),
      seedIngredient("Ingredient loser"),
    ]);
    const [liveEntry, removedEntry] = await Promise.all([
      seedIngredientEntry({
        mealId: meal.id,
        ledgerPartyId: party.id,
        ingredientId: lose.id,
        amount: { value: 2.5, unit: "tbsp" },
      }),
      seedIngredientEntry({
        mealId: meal.id,
        ledgerPartyId: party.id,
        ingredientId: lose.id,
        amount: { value: 3, unit: "pinch" },
      }),
    ]);
    await getDb(ctx.db)
      .update(mealFoodEntry)
      .set({ deletedAt: new Date() })
      .where(eq(mealFoodEntry.id, removedEntry.id));

    await mergeIngredients(
      ctx.db,
      { keepId: keep.shortcode, mergeIds: [lose.shortcode] },
      ctx.actor,
    );

    const moved = await getDb(ctx.db)
      .select({
        id: mealFoodEntry.id,
        ingredientId: mealFoodEntry.ingredientId,
        amountValue: mealFoodEntry.amountValue,
        amountUnit: mealFoodEntry.amountUnit,
        deletedAt: mealFoodEntry.deletedAt,
      })
      .from(mealFoodEntry)
      .where(inArray(mealFoodEntry.id, [liveEntry.id, removedEntry.id]));
    expect(moved).toEqual(
      expect.arrayContaining([
        {
          id: liveEntry.id,
          ingredientId: keep.id,
          amountValue: 2.5,
          amountUnit: "tbsp",
          deletedAt: null,
        },
        {
          id: removedEntry.id,
          ingredientId: keep.id,
          amountValue: 3,
          amountUnit: "pinch",
          deletedAt: expect.any(Date),
        },
      ]),
    );
    await expect(
      getDb(ctx.db)
        .select()
        .from(ingredient)
        .where(eq(ingredient.id, lose.id))
        .limit(1)
        .then((rows) => rows[0]),
    ).resolves.toBeUndefined();
  });

  it("re-points product entries during merge without changing the amount", async () => {
    const [meal, party, keep, lose] = await Promise.all([
      seedMeal(),
      seedParty("Product merge eater"),
      seedProduct("Product keeper"),
      seedProduct("Product loser"),
    ]);
    const entry = await seedProductEntry({
      mealId: meal.id,
      ledgerPartyId: party.id,
      productId: lose.id,
      amount: { value: 42.5, unit: "g" },
    });

    const preview = await previewMergeProducts(ctx.db, {
      keepId: keep.id,
      mergeIds: [lose.id],
    });
    expect(preview.changes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "repoint-meal-food-entries",
          total: 1,
        }),
      ]),
    );
    await mergeProducts(
      ctx.db,
      {
        keepId: parseShortcodeFor("product", keep.shortcode),
        mergeIds: [parseShortcodeFor("product", lose.shortcode)],
      },
      ctx.actor,
    );

    const [moved] = await getDb(ctx.db)
      .select({
        productId: mealFoodEntry.productId,
        amountValue: mealFoodEntry.amountValue,
        amountUnit: mealFoodEntry.amountUnit,
      })
      .from(mealFoodEntry)
      .where(and(eq(mealFoodEntry.id, entry.id), notDeleted(mealFoodEntry)))
      .limit(1);
    expect(moved).toEqual({
      productId: keep.id,
      amountValue: 42.5,
      amountUnit: "g",
    });
  });

  it("blocks party deletion and re-points entries during party merge", async () => {
    const [meal, keep, lose, product] = await Promise.all([
      seedMeal(),
      seedParty("Party keeper"),
      seedParty("Party loser"),
      seedProduct("Party merge food"),
    ]);
    const entry = await seedProductEntry({
      mealId: meal.id,
      ledgerPartyId: lose.id,
      productId: product.id,
      amount: { value: 17.25, unit: "g" },
    });
    const loseCode = parseShortcodeFor("ledgerParty", lose.shortcode);

    await expect(
      deleteLedgerParties(ctx.db, [loseCode], ctx.actor),
    ).rejects.toThrow("meal food entries");
    const result = await mergeLedgerParties(
      ctx.db,
      {
        keepId: parseShortcodeFor("ledgerParty", keep.shortcode),
        mergeIds: [loseCode],
      },
      ctx.actor,
    );
    expect(result.mergeSummary.foodEntryEdgesRepointed).toBe(1);

    const [moved] = await getDb(ctx.db)
      .select({
        ledgerPartyId: mealFoodEntry.ledgerPartyId,
        amountValue: mealFoodEntry.amountValue,
        amountUnit: mealFoodEntry.amountUnit,
      })
      .from(mealFoodEntry)
      .where(
        and(eq(mealFoodEntry.id, entry.id), isNull(mealFoodEntry.deletedAt)),
      )
      .limit(1);
    expect(moved).toEqual({
      ledgerPartyId: keep.id,
      amountValue: 17.25,
      amountUnit: "g",
    });
  });
});
