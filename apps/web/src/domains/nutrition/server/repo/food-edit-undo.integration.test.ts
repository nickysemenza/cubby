import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { and, eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { updateIngredient } from "~/domains/ingredient/server/repo/crud";
import { getMealNutrition } from "~/domains/meal/server/service/meal-nutrition.service";
import { updateProduct } from "~/domains/product/server/repo/crud";
import { reportBindings as productReportBindings } from "~/domains/product/server/repo/report-bindings";
import { createRecipe, updateRecipe } from "~/domains/recipe/server/repo/crud";
import { RecipeCostingService } from "~/domains/recipe/server/repo/recipe-costing";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import { insertAndReturn } from "~/server/db/helpers/crud";
import { notDeleted } from "~/server/db/helpers/predicates";
import { amountToColumns } from "~/server/db/helpers/transform";
import {
  coachingCheckIn,
  coachingProgram,
  ingredient,
  inventoryEntry,
  mealFoodEntry,
  mealRecipe,
  mealRecipePortion,
  product,
  productUnitMappings,
  recipe,
} from "~/server/db/schema";
import { ReportExecution } from "~/server/generic/entity-report/repo/dependency";
import {
  runLatestUndoableMerge,
  runUndoMerge,
} from "~/server/generic/merge/operations/merge-undo.server";

import {
  inspectLatestFoodEditUndo,
  retryFoodEditRecalculation,
  undoFoodEditReceipt,
} from "./food-edit-undo-engine";
import { readRecipeUndoSnapshot } from "./food-edit-undo-record";

const noopUsdaClient = {
  findFoodsBatch: async (lookups: readonly unknown[]) =>
    lookups.map(() => null),
};

describe("food and recipe edit Undo vertical slice", () => {
  const ctx = withTestDb();

  const costingServices = () => ({
    recipeCosting: new RecipeCostingService(ctx.db, noopUsdaClient),
  });

  it("proves 380 -> 370 -> 150 g (555) -> Undo -> 570 while preserving portion, manual food, stock, coaching, and merge-undo isolation", async () => {
    const eater = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic Eater",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const shelf = await insertFieldsFixture(ctx.db, "location", {
      name: "Synthetic Pantry",
      type: "room",
    });
    const grain = await insertFieldsFixture(ctx.db, "ingredient", {
      name: "Synthetic Cereal Grain",
    });
    const pack = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic Cereal Box",
      ingredientId: grain.id,
      labelNutrition: {
        servingGrams: 100,
        nutrients: { kcal: 380 },
        source: null,
      },
    });
    const packCode = parseShortcodeFor("product", pack.shortcode);
    const subject = { kind: "product", productId: packCode } as const;

    const stock = await insertFieldsFixture(ctx.db, "inventory", {
      productId: pack.id,
      locationId: shelf.id,
      amountValue: 2,
      amountUnit: "each",
    });
    const program = await insertAndReturn(ctx.db, coachingProgram, {
      memberId: eater.id,
      goalKind: "maintain",
      weeklyRatePct: 0,
      coachingMode: "adaptive",
      calorieFloorKcal: 1500,
      activeTargetKcal: 2100,
      activeMacroTargets: null,
      proteinTargetMode: "fixed_grams",
      proteinTargetValue: 140,
      fatSharePct: 30,
      dayDistribution: {
        mode: "weekday_weekend",
        weekendShiftPct: 12,
        weekendDays: ["sat", "sun"],
      },
      sourcePrecedence: {
        intake: ["cubby_diary", "historical_import"],
        beforeCutoverIntake: ["historical_import", "cubby_diary"],
        weight: ["health_archive", "historical_import"],
      },
      checkInWeekday: 1,
      effectiveFrom: "2027-01-01",
    });
    const checkIn = await insertAndReturn(ctx.db, coachingCheckIn, {
      memberId: eater.id,
      programId: program.id,
      checkInDate: "2027-01-01",
      windowFrom: "2026-12-19",
      windowTo: "2027-01-01",
      algorithmVersion: "v1",
      status: "accepted",
      proposal: {
        algorithmVersion: "v1",
        checkInDate: "2027-01-01",
        windowFrom: "2026-12-19",
        windowTo: "2027-01-01",
        recommendation: "maintain",
        isHeld: false,
        holdReason: null,
        confidence: "high",
        previousTargetKcal: 2100,
        proposedTargetKcal: 2100,
        deltaKcal: 0,
        proposedMacroTargets: null,
        trendWeightKg: 75,
        trendWeightStartKg: 75,
        weightVelocityKgPerWeek: 0,
        expenditureKcal: 2100,
        expenditureUncertaintyKcal: 50,
        validIntakeDays14: 14,
        fastingDays14: 0,
        partialOrUncertainDays14: 0,
        weighInDays14: 14,
        safetyAdjustments: [],
        uncertainDays: [],
        explanationSteps: [],
        disclaimer: "synthetic",
      },
      acceptedTargetKcal: 2100,
      acceptedMacroTargets: null,
      decidedAt: new Date("2027-01-01T08:00:00Z"),
    });

    const mealRow = await insertFieldsFixture(ctx.db, "meal", {
      date: "2027-01-02",
      mealType: "breakfast",
    });
    const mealCode = parseShortcodeFor("meal", mealRow.shortcode);

    const linkedEntry = await insertAndReturn(ctx.db, mealFoodEntry, {
      mealId: mealRow.id,
      ledgerPartyId: eater.id,
      sourceKind: "product",
      productId: pack.id,
      ...amountToColumns({ value: 100, unit: "g" }),
      intakeIntent: "logged",
    });
    await insertAndReturn(ctx.db, mealFoodEntry, {
      mealId: mealRow.id,
      ledgerPartyId: eater.id,
      sourceKind: "manual",
      name: "Synthetic Manual Toast",
      nutrients: { kcal: 400 },
      intakeIntent: "logged",
    });

    const readLinkedAndManual = async () => {
      const nutrition = await getMealNutrition(
        ctx.db,
        { mealId: mealCode },
        noopUsdaClient,
      );
      const foods = nutrition.people[0]?.foods ?? [];
      const linked = foods.find((f) => f.sourceKind === "product");
      const manual = foods.find((f) => f.sourceKind === "manual");
      return {
        linkedKcal:
          linked?.totals.nutrition.kcal.status === "complete"
            ? linked.totals.nutrition.kcal.lower
            : null,
        manualKcal:
          manual?.totals.nutrition.kcal.status === "complete"
            ? manual.totals.nutrition.kcal.lower
            : null,
      };
    };

    // Initial: 380 kcal/100 g at 100 g -> 380 kcal; manual -> 400 kcal.
    expect(await readLinkedAndManual()).toEqual({
      linkedKcal: 380,
      manualKcal: 400,
    });

    // Step 1: correct product nutrition 380 -> 370.
    await updateProduct(
      ctx.db,
      pack.id,
      {
        labelNutrition: {
          servingGrams: 100,
          nutrients: { kcal: 370 },
          source: null,
        },
      },
      ctx.actor,
    );
    expect(await readLinkedAndManual()).toEqual({
      linkedKcal: 370,
      manualKcal: 400,
    });

    // Step 2: change logged portion 100 g -> 150 g -> 555 kcal.
    await getDb(ctx.db)
      .update(mealFoodEntry)
      .set(amountToColumns({ value: 150, unit: "g" }))
      .where(eq(mealFoodEntry.id, linkedEntry.id));
    expect(await readLinkedAndManual()).toEqual({
      linkedKcal: 555,
      manualKcal: 400,
    });

    // Step 3: inspect latest food edit -> undoable.
    const statusBeforeUndo = await inspectLatestFoodEditUndo(ctx.db, subject);
    expect(statusBeforeUndo.status).toBe("undoable");
    if (statusBeforeUndo.status !== "undoable")
      throw new Error("expected undoable");
    expect(statusBeforeUndo.summary).toBe(
      "Nutrition label (380 → 370 kcal / 100 g)",
    );

    // Merge undo must NOT confuse this food-edit receipt for a merge receipt.
    expect(
      (await runLatestUndoableMerge(ctx.db, { id: packCode })).status,
    ).toBe("none");
    const mergeAttempt = await runUndoMerge(
      ctx.db,
      { id: packCode, receiptId: statusBeforeUndo.receiptId },
      ctx.actor,
    );
    expect(mergeAttempt.status).toBe("refused");

    // Step 4: Undo the nutrition correction -> 150 g at restored 380 = 570 kcal!
    const undone = await undoFoodEditReceipt(
      ctx.db,
      { subject, receiptId: statusBeforeUndo.receiptId },
      ctx.actor,
      costingServices(),
    );
    expect(undone).toMatchObject({
      status: "undone",
      alreadyUndone: false,
      recalculation: { status: "fresh" },
    });
    expect(await readLinkedAndManual()).toEqual({
      linkedKcal: 570,
      manualKcal: 400,
    });

    // Verify logged portion stayed 150 g, stock stayed 2, coaching target stayed 2100.
    const [reloadedEntry] = await getDb(ctx.db)
      .select({ amountValue: mealFoodEntry.amountValue })
      .from(mealFoodEntry)
      .where(eq(mealFoodEntry.id, linkedEntry.id));
    expect(reloadedEntry?.amountValue).toBe(150);

    const [reloadedStock] = await getDb(ctx.db)
      .select({ amountValue: inventoryEntry.amountValue })
      .from(inventoryEntry)
      .where(eq(inventoryEntry.id, stock.id));
    expect(reloadedStock?.amountValue).toBe(2);

    const [reloadedCheckIn] = await getDb(ctx.db)
      .select({ acceptedTargetKcal: coachingCheckIn.acceptedTargetKcal })
      .from(coachingCheckIn)
      .where(eq(coachingCheckIn.id, checkIn.id));
    expect(reloadedCheckIn?.acceptedTargetKcal).toBe(2100);

    // Duplicate Undo is idempotent and never runs the inverse twice.
    const dup = await undoFoodEditReceipt(
      ctx.db,
      { subject, receiptId: statusBeforeUndo.receiptId },
      ctx.actor,
      costingServices(),
    );
    expect(dup).toMatchObject({
      status: "undone",
      alreadyUndone: true,
    });

    // Operator report exposes food-edit undo receipt summary.
    const operatorReport = await new ReportExecution({
      db: ctx.db,
      id: packCode,
      slots: ["product.operator"],
      viewer: async () => ({ id: eater.id }),
      actor: ctx.actor,
    }).read(productReportBindings["product.operator"]);
    expect(
      operatorReport.blocks.some(
        (b) => "title" in b && b.title === "Food edit undo receipts",
      ),
    ).toBe(true);
  });

  it("preserves later unrelated product edits, restores unit mappings, and refuses later same-field edits including away-and-back", async () => {
    const pack = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic Oat Mix",
      notes: "Initial note",
      labelNutrition: {
        servingGrams: 100,
        nutrients: { kcal: 380 },
        source: null,
      },
    });
    const packCode = parseShortcodeFor("product", pack.shortcode);
    const subject = { kind: "product", productId: packCode } as const;

    // Seed an exact unit mapping row.
    const originalMapping = await insertAndReturn(ctx.db, productUnitMappings, {
      productId: pack.id,
      aValue: 1,
      aUnit: "cup",
      bValue: 90,
      bUnit: "g",
      source: "measured",
    });

    // Edit 1: nutrition 380 -> 370 + unit mappings changed.
    await updateProduct(
      ctx.db,
      pack.id,
      {
        labelNutrition: {
          servingGrams: 100,
          nutrients: { kcal: 370 },
          source: null,
        },
        unitMappings: [
          {
            a: { value: 1, unit: "cup" },
            b: { value: 85, unit: "g" },
            source: "measured",
          },
        ],
      },
      ctx.actor,
    );
    const r1 = await inspectLatestFoodEditUndo(ctx.db, subject);
    if (r1.status !== "undoable") throw new Error("expected undoable r1");

    // Later UNRELATED edit to name & notes must survive Undo of r1!
    await updateProduct(
      ctx.db,
      pack.id,
      { name: "Synthetic Oat Mix (Renamed)", notes: "Updated pantry note" },
      ctx.actor,
    );

    const undoneR1 = await undoFoodEditReceipt(
      ctx.db,
      { subject, receiptId: r1.receiptId },
      ctx.actor,
      costingServices(),
    );
    expect(undoneR1.status).toBe("undone");

    const [restoredPack] = await getDb(ctx.db)
      .select()
      .from(product)
      .where(eq(product.id, pack.id));
    expect(restoredPack?.labelNutrition?.nutrients?.kcal).toBe(380);
    expect(restoredPack?.name).toBe("Synthetic Oat Mix (Renamed)");
    expect(restoredPack?.notes).toBe("Updated pantry note");

    const restoredMappings = await getDb(ctx.db)
      .select()
      .from(productUnitMappings)
      .where(
        and(
          eq(productUnitMappings.productId, pack.id),
          notDeleted(productUnitMappings),
        ),
      );
    expect(restoredMappings).toHaveLength(1);
    expect(restoredMappings[0]?.id).toBe(originalMapping.id);
    expect(restoredMappings[0]?.bValue).toBe(90);

    // Same-field edit away and back: 380 -> 370 (R2) -> 360 (R3) -> 370 (R4).
    // Current kcal IS 370 (same as R2.after), yet undoing R2 must REFUSE!
    await updateProduct(
      ctx.db,
      pack.id,
      {
        labelNutrition: {
          servingGrams: 100,
          nutrients: { kcal: 370 },
          source: null,
        },
      },
      ctx.actor,
    );
    const r2 = await inspectLatestFoodEditUndo(ctx.db, subject);
    if (r2.status !== "undoable") throw new Error("expected undoable r2");

    await updateProduct(
      ctx.db,
      pack.id,
      {
        labelNutrition: {
          servingGrams: 100,
          nutrients: { kcal: 360 },
          source: null,
        },
      },
      ctx.actor,
    );
    await updateProduct(
      ctx.db,
      pack.id,
      {
        labelNutrition: {
          servingGrams: 100,
          nutrients: { kcal: 370 },
          source: null,
        },
      },
      ctx.actor,
    );

    const refusedR2 = await undoFoodEditReceipt(
      ctx.db,
      { subject, receiptId: r2.receiptId },
      ctx.actor,
      costingServices(),
    );
    expect(refusedR2.status).toBe("refused");
    if (refusedR2.status !== "refused") throw new Error("expected refused");
    expect(refusedR2.conflicts.some((c) => c.kind === "newer_edit")).toBe(true);
  });

  it("undoes ingredient derivation edits while preserving later unrelated ingredient renames", async () => {
    const rawRice = await insertFieldsFixture(ctx.db, "ingredient", {
      name: "Synthetic Raw Rice",
    });
    const rawRiceCode = parseShortcodeFor("ingredient", rawRice.shortcode);
    const cookedRice = await insertFieldsFixture(ctx.db, "ingredient", {
      name: "Synthetic Cooked Rice",
    });
    const cookedCode = parseShortcodeFor("ingredient", cookedRice.shortcode);
    const subject = { kind: "ingredient", ingredientId: cookedCode } as const;

    await updateIngredient(
      ctx.db,
      cookedRice.id,
      {
        derivedFromIngredientId: rawRiceCode,
        yieldFactor: 2.3,
        nutritionMode: "conserved",
      },
      ctx.actor,
    );
    const receipt = await inspectLatestFoodEditUndo(ctx.db, subject);
    if (receipt.status !== "undoable") throw new Error("expected undoable");

    // Later unrelated rename survives Undo.
    await updateIngredient(
      ctx.db,
      cookedRice.id,
      { name: "Synthetic Steamed Rice", usuallyOnHand: true },
      ctx.actor,
    );

    const undone = await undoFoodEditReceipt(
      ctx.db,
      { subject, receiptId: receipt.receiptId },
      ctx.actor,
      costingServices(),
    );
    expect(undone.status).toBe("undone");

    const [row] = await getDb(ctx.db)
      .select()
      .from(ingredient)
      .where(eq(ingredient.id, cookedRice.id));
    expect(row?.derivedFromIngredientId).toBeNull();
    expect(row?.yieldFactor).toBeNull();
    expect(row?.nutritionMode).toBeNull();
    expect(row?.name).toBe("Synthetic Steamed Rice");
    expect(row?.usuallyOnHand).toBe(true);
  });

  it("restores exact recipe section/line/option IDs and steps including cooked batch & leftovers, and refuses stranded preparation decisions or newer edits", async () => {
    const eater = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic Cook",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const beans = await insertFieldsFixture(ctx.db, "ingredient", {
      name: "Synthetic White Beans",
    });
    const beansCode = parseShortcodeFor("ingredient", beans.shortcode);
    await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic White Beans Can",
      ingredientId: beans.id,
      labelNutrition: {
        servingGrams: 100,
        nutrients: { kcal: 100 },
        source: null,
      },
    });
    const spinach = await insertFieldsFixture(ctx.db, "ingredient", {
      name: "Synthetic Baby Spinach",
    });
    const spinachCode = parseShortcodeFor("ingredient", spinach.shortcode);
    await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic Spinach Bag",
      ingredientId: spinach.id,
      labelNutrition: {
        servingGrams: 100,
        nutrients: { kcal: 20 },
        source: null,
      },
    });
    const kale = await insertFieldsFixture(ctx.db, "ingredient", {
      name: "Synthetic Kale",
    });
    const kaleCode = parseShortcodeFor("ingredient", kale.shortcode);

    const created = await createRecipe(
      ctx.db,
      {
        name: "Synthetic Skillet",
        servings: 2,
        notes: "Original method",
        sections: [
          {
            name: "Skillet",
            instructions: [
              { instruction: "Warm the beans." },
              { instruction: "Fold in spinach." },
            ],
            ingredients: [
              {
                type: "ingredient",
                ingredientId: beansCode,
                recipeId: null,
                amounts: [{ value: 200, unit: "g" }],
                rawLine: "200 g white beans",
                optional: false,
              },
              {
                type: "ingredient",
                ingredientId: spinachCode,
                recipeId: null,
                amounts: [{ value: 100, unit: "g" }],
                rawLine: "100 g spinach",
                optional: false,
                options: [
                  {
                    type: "ingredient",
                    ingredientId: kaleCode,
                    amounts: [{ value: 100, unit: "g" }],
                  },
                ],
              },
            ],
          },
        ],
      },
      ctx.actor,
    );
    const recipeId = created.id;
    const [recipeRow] = await getDb(ctx.db)
      .select({ id: recipe.id, shortcode: recipe.shortcode })
      .from(recipe)
      .where(eq(recipe.shortcode, recipeId));
    if (!recipeRow) throw new Error("recipe row missing");
    const recipeCode = parseShortcodeFor("recipe", recipeRow.shortcode);
    const subject = { kind: "recipe", recipeId: recipeCode } as const;

    const services = costingServices();
    await services.recipeCosting.recompute([recipeRow.id]);

    const originalSnapshot = await readRecipeUndoSnapshot(ctx.db, recipeRow.id);
    if (!originalSnapshot) throw new Error("missing original snapshot");
    const origSection = originalSnapshot.sections[0]!;
    const origBeansLine = origSection.ingredients[0]!;
    const origSpinachLine = origSection.ingredients[1]!;
    const origKaleOption = origSpinachLine.options[0]!;

    // Cook Day 1 batch with a decision on the surviving beans line + Day 2 leftovers.
    const day1Meal = await insertFieldsFixture(ctx.db, "meal", {
      date: "2027-01-03",
      mealType: "dinner",
    });
    const day2Meal = await insertFieldsFixture(ctx.db, "meal", {
      date: "2027-01-04",
      mealType: "lunch",
    });
    const batch = await insertAndReturn(ctx.db, mealRecipe, {
      mealId: day1Meal.id,
      recipeId: recipeRow.id,
      scale: 1,
      decisions: {
        [origBeansLine.id]: { amountsOverride: [{ value: 200, unit: "g" }] },
      },
    });
    await insertAndReturn(ctx.db, mealRecipePortion, {
      mealId: day1Meal.id,
      mealRecipeId: batch.id,
      ledgerPartyId: eater.id,
      ...amountToColumns({ value: 1, unit: "serving" }),
      intakeIntent: "logged",
    });
    const leftoverPortion = await insertAndReturn(ctx.db, mealRecipePortion, {
      mealId: day2Meal.id,
      mealRecipeId: batch.id,
      ledgerPartyId: eater.id,
      ...amountToColumns({ value: 0.5, unit: "serving" }),
      intakeIntent: "logged",
    });

    // Original recipe total: 200g beans (200 kcal) + 100g spinach (20 kcal) = 220 kcal / 2 servings = 110 kcal/serving.
    const readBatchPortionKcal = async (mealShortcode: string) => {
      const nutrition = await getMealNutrition(
        ctx.db,
        { mealId: parseShortcodeFor("meal", mealShortcode) },
        noopUsdaClient,
        services.recipeCosting,
      );
      const item = nutrition.people[0]?.foods.find(
        (food) => food.sourceKind === "recipe",
      );
      return item?.totals.nutrition.kcal.status === "complete"
        ? item.totals.nutrition.kcal.lower
        : null;
    };

    expect(await readBatchPortionKcal(day1Meal.shortcode)).toBeCloseTo(110, 1);
    expect(await readBatchPortionKcal(day2Meal.shortcode)).toBeCloseTo(55, 1);

    // Edit recipe: change steps, double beans to 400 g, DROP spinach line & kale option!
    await updateRecipe(
      ctx.db,
      recipeRow.id,
      {
        notes: "Edited method",
        sections: [
          {
            id: origSection.id,
            name: "Skillet Edited",
            instructions: [{ instruction: "Sear the beans only." }],
            ingredients: [
              {
                id: origBeansLine.id,
                type: "ingredient",
                ingredientId: beansCode,
                recipeId: null,
                amounts: [{ value: 400, unit: "g" }],
                rawLine: "400 g white beans",
                optional: false,
              },
            ],
          },
        ],
      },
      ctx.actor,
    );
    await services.recipeCosting.recompute([recipeRow.id]);

    // Later ordinary portion change on leftover meal: 0.5 -> 0.75 serving.
    await getDb(ctx.db)
      .update(mealRecipePortion)
      .set(amountToColumns({ value: 0.75, unit: "serving" }))
      .where(eq(mealRecipePortion.id, leftoverPortion.id));

    const latestEdit = await inspectLatestFoodEditUndo(ctx.db, subject);
    if (latestEdit.status !== "undoable") throw new Error("expected undoable");

    // Undo the recipe edit!
    const undone = await undoFoodEditReceipt(
      ctx.db,
      { subject, receiptId: latestEdit.receiptId },
      ctx.actor,
      services,
    );
    expect(undone).toMatchObject({
      status: "undone",
      alreadyUndone: false,
      recalculation: { status: "fresh" },
    });

    // Exact section ID, line IDs (including re-inserted spinach line!), option ID, and steps restored!
    const restoredSnapshot = await readRecipeUndoSnapshot(ctx.db, recipeRow.id);
    expect(restoredSnapshot).toEqual(originalSnapshot);
    expect(restoredSnapshot?.sections[0]?.id).toBe(origSection.id);
    expect(restoredSnapshot?.sections[0]?.ingredients[1]?.id).toBe(
      origSpinachLine.id,
    );
    expect(restoredSnapshot?.sections[0]?.ingredients[1]?.options[0]?.id).toBe(
      origKaleOption.id,
    );
    expect(restoredSnapshot?.sections[0]?.instructions).toEqual([
      { text: "Warm the beans." },
      { text: "Fold in spinach." },
    ]);

    // Both Day 1 cooked meal (1 serving -> 110 kcal) and Day 2 leftover (0.75 serving -> 82.5 kcal) recalculate!
    expect(await readBatchPortionKcal(day1Meal.shortcode)).toBeCloseTo(110, 1);
    expect(await readBatchPortionKcal(day2Meal.shortcode)).toBeCloseTo(82.5, 1);

    // Now test refusal when a cooked preparation decision references a line Undo would remove!
    await updateRecipe(
      ctx.db,
      recipeRow.id,
      {
        sections: [
          {
            id: origSection.id,
            name: "Skillet",
            instructions: [
              { instruction: "Warm the beans." },
              { instruction: "Fold in spinach." },
            ],
            ingredients: [
              {
                id: origBeansLine.id,
                type: "ingredient",
                ingredientId: beansCode,
                recipeId: null,
                amounts: [{ value: 200, unit: "g" }],
                optional: false,
              },
              {
                id: origSpinachLine.id,
                type: "ingredient",
                ingredientId: spinachCode,
                recipeId: null,
                amounts: [{ value: 100, unit: "g" }],
                optional: false,
              },
              {
                type: "ingredient",
                ingredientId: kaleCode,
                recipeId: null,
                amounts: [{ value: 50, unit: "g" }],
                optional: false,
              },
            ],
          },
        ],
      },
      ctx.actor,
    );
    const addLineReceipt = await inspectLatestFoodEditUndo(ctx.db, subject);
    if (addLineReceipt.status !== "undoable")
      throw new Error("expected undoable");
    const afterAddSnapshot = await readRecipeUndoSnapshot(ctx.db, recipeRow.id);
    const newKaleLineId = afterAddSnapshot?.sections[0]?.ingredients[2]?.id;
    if (!newKaleLineId) throw new Error("expected new kale line");

    await getDb(ctx.db)
      .update(mealRecipe)
      .set({
        decisions: {
          [origBeansLine.id]: { amountsOverride: [{ value: 200, unit: "g" }] },
          [newKaleLineId]: { substituteIngredientId: spinachCode },
        },
      })
      .where(eq(mealRecipe.id, batch.id));

    const blockedByPrep = await undoFoodEditReceipt(
      ctx.db,
      { subject, receiptId: addLineReceipt.receiptId },
      ctx.actor,
      services,
    );
    expect(blockedByPrep.status).toBe("refused");
    if (blockedByPrep.status !== "refused") throw new Error("expected refused");
    expect(blockedByPrep.conflicts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "preparation_decision",
          entity: "meal",
          id: day1Meal.shortcode,
        }),
      ]),
    );

    // Clear the blocking decision, then prove A -> B -> C recipe edit refusal.
    await getDb(ctx.db)
      .update(mealRecipe)
      .set({ decisions: null })
      .where(eq(mealRecipe.id, batch.id));

    await updateRecipe(ctx.db, recipeRow.id, { notes: "Edit B" }, ctx.actor);
    const receiptB = await inspectLatestFoodEditUndo(ctx.db, subject);
    if (receiptB.status !== "undoable") throw new Error("expected receiptB");

    await updateRecipe(ctx.db, recipeRow.id, { notes: "Edit C" }, ctx.actor);
    const receiptC = await inspectLatestFoodEditUndo(ctx.db, subject);
    if (receiptC.status !== "undoable") throw new Error("expected receiptC");

    const refusedB = await undoFoodEditReceipt(
      ctx.db,
      { subject, receiptId: receiptB.receiptId },
      ctx.actor,
      services,
    );
    expect(refusedB.status).toBe("refused");
    if (refusedB.status !== "refused") throw new Error("expected refused");
    expect(refusedB.conflicts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "newer_edit",
          blockingReceiptId: receiptC.receiptId,
        }),
      ]),
    );
  });

  it("surfaces pending nutrition recalculation on post-commit drain failure and retries cleanly without re-running Undo", async () => {
    const beans = await insertFieldsFixture(ctx.db, "ingredient", {
      name: "Synthetic Lentils",
    });
    const beansCode = parseShortcodeFor("ingredient", beans.shortcode);
    await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic Lentils Bag",
      ingredientId: beans.id,
      labelNutrition: {
        servingGrams: 100,
        nutrients: { kcal: 120 },
        source: null,
      },
    });
    const created = await createRecipe(
      ctx.db,
      {
        name: "Synthetic Lentil Soup",
        servings: 2,
        sections: [
          {
            name: "Pot",
            instructions: [{ instruction: "Simmer lentils." }],
            ingredients: [
              {
                type: "ingredient",
                ingredientId: beansCode,
                recipeId: null,
                amounts: [{ value: 200, unit: "g" }],
                optional: false,
              },
            ],
          },
        ],
      },
      ctx.actor,
    );
    const [recipeRow] = await getDb(ctx.db)
      .select({ id: recipe.id, shortcode: recipe.shortcode })
      .from(recipe)
      .where(eq(recipe.shortcode, created.id));
    if (!recipeRow) throw new Error("recipe row missing");
    const recipeCode = parseShortcodeFor("recipe", recipeRow.shortcode);
    const subject = { kind: "recipe", recipeId: recipeCode } as const;

    const realServices = costingServices();
    await realServices.recipeCosting.recompute([recipeRow.id]);

    await updateRecipe(ctx.db, recipeRow.id, { servings: 4 }, ctx.actor);
    const receipt = await inspectLatestFoodEditUndo(ctx.db, subject);
    if (receipt.status !== "undoable") throw new Error("expected undoable");

    // Simulate post-commit recalculation failure.
    const failingServices = {
      recipeCosting: {
        recompute: async () => {
          throw new Error("Synthetic recalculation outage");
        },
        computeTotalsWithDecisions:
          realServices.recipeCosting.computeTotalsWithDecisions.bind(
            realServices.recipeCosting,
          ),
      },
    };
    const undone = await undoFoodEditReceipt(
      ctx.db,
      { subject, receiptId: receipt.receiptId },
      ctx.actor,
      failingServices,
    );
    expect(undone).toMatchObject({
      status: "undone",
      alreadyUndone: false,
      recalculation: {
        status: "pending",
        pendingRecipeCount: 1,
        message: "Edit undone · Nutrition update pending",
        error: "Synthetic recalculation outage",
      },
    });

    // Recipe itself was restored to servings=2, and totals remain visibly stale (`totalsComputedAt === null`).
    const [staleRecipe] = await getDb(ctx.db)
      .select({
        servings: recipe.servings,
        totalsComputedAt: recipe.totalsComputedAt,
      })
      .from(recipe)
      .where(eq(recipe.id, recipeRow.id));
    expect(staleRecipe?.servings).toBe(2);
    expect(staleRecipe?.totalsComputedAt).toBeNull();

    // Inspection reports already_undone with pending recalculation.
    const statusWhilePending = await inspectLatestFoodEditUndo(ctx.db, subject);
    expect(statusWhilePending).toMatchObject({
      status: "already_undone",
      recalculation: {
        status: "pending",
        pendingRecipeCount: 1,
        message: "Edit undone · Nutrition update pending",
      },
    });

    // Retry recalculation without re-running Undo.
    const retried = await retryFoodEditRecalculation(
      ctx.db,
      subject,
      realServices,
    );
    expect(retried).toMatchObject({
      recomputedRecipes: 1,
      recalculation: { status: "fresh", pendingRecipeCount: 0 },
    });

    const [freshRecipe] = await getDb(ctx.db)
      .select({
        servings: recipe.servings,
        totalsComputedAt: recipe.totalsComputedAt,
      })
      .from(recipe)
      .where(eq(recipe.id, recipeRow.id));
    expect(freshRecipe?.servings).toBe(2);
    expect(freshRecipe?.totalsComputedAt).not.toBeNull();

    // Duplicate Undo returns alreadyUndone: true and fresh.
    const dup = await undoFoodEditReceipt(
      ctx.db,
      { subject, receiptId: receipt.receiptId },
      ctx.actor,
      realServices,
    );
    expect(dup).toMatchObject({
      status: "undone",
      alreadyUndone: true,
      recalculation: { status: "fresh" },
    });
  });

  it("refuses older label Undo after 11 unrelated mapping edits, blocks product unlink used by a cooked batch, and retries stale recipes on relink Undo", async () => {
    const ingA = await insertFieldsFixture(ctx.db, "ingredient", {
      name: "Synthetic Grain A",
    });
    const ingB = await insertFieldsFixture(ctx.db, "ingredient", {
      name: "Synthetic Grain B",
    });
    const ingC = await insertFieldsFixture(ctx.db, "ingredient", {
      name: "Synthetic Grain C",
    });
    const ingCCode = parseShortcodeFor("ingredient", ingC.shortcode);

    const pack = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic Multi-Edit Pack",
      ingredientId: ingA.id,
      labelNutrition: {
        servingGrams: 100,
        nutrients: { kcal: 380 },
        source: null,
      },
    });
    const packCode = parseShortcodeFor("product", pack.shortcode);
    const subject = { kind: "product", productId: packCode } as const;

    // Label 380 -> 370 (R1) -> 360 -> 370, followed by 11 unrelated unit-mapping edits.
    await updateProduct(
      ctx.db,
      pack.id,
      {
        labelNutrition: {
          servingGrams: 100,
          nutrients: { kcal: 370 },
          source: null,
        },
      },
      ctx.actor,
    );
    const r1 = await inspectLatestFoodEditUndo(ctx.db, subject);
    if (r1.status !== "undoable") throw new Error("expected undoable r1");

    await updateProduct(
      ctx.db,
      pack.id,
      {
        labelNutrition: {
          servingGrams: 100,
          nutrients: { kcal: 360 },
          source: null,
        },
      },
      ctx.actor,
    );
    await updateProduct(
      ctx.db,
      pack.id,
      {
        labelNutrition: {
          servingGrams: 100,
          nutrients: { kcal: 370 },
          source: null,
        },
      },
      ctx.actor,
    );
    for (let i = 1; i <= 11; i++) {
      await updateProduct(
        ctx.db,
        pack.id,
        {
          unitMappings: [
            {
              a: { value: 1, unit: "cup" },
              b: { value: 80 + i, unit: "g" },
              source: "measured",
            },
          ],
        },
        ctx.actor,
      );
    }

    const refusedR1 = await undoFoodEditReceipt(
      ctx.db,
      { subject, receiptId: r1.receiptId },
      ctx.actor,
      costingServices(),
    );
    expect(refusedR1.status).toBe("refused");
    if (refusedR1.status !== "refused") throw new Error("expected refused");
    expect(refusedR1.conflicts.some((c) => c.kind === "newer_edit")).toBe(true);

    // Relink A -> B -> C, and seed a recipe using C + a meal explicitly picking pack on C.
    await updateProduct(ctx.db, pack.id, { ingredientId: ingB.id }, ctx.actor);
    await updateProduct(ctx.db, pack.id, { ingredientId: ingC.id }, ctx.actor);
    const relinkBC = await inspectLatestFoodEditUndo(ctx.db, subject);
    if (relinkBC.status !== "undoable") {
      throw new Error(
        `expected relinkBC undoable, got ${JSON.stringify(relinkBC)}`,
      );
    }

    const createdC = await createRecipe(
      ctx.db,
      {
        name: "Synthetic Grain C Porridge",
        servings: 2,
        sections: [
          {
            name: "Pot",
            instructions: [{ instruction: "Cook grain C." }],
            ingredients: [
              {
                type: "ingredient",
                ingredientId: ingCCode,
                recipeId: null,
                amounts: [{ value: 100, unit: "g" }],
                optional: false,
              },
            ],
          },
        ],
      },
      ctx.actor,
    );
    const [recipeCRow] = await getDb(ctx.db)
      .select({ id: recipe.id })
      .from(recipe)
      .where(eq(recipe.shortcode, createdC.id));
    if (!recipeCRow) throw new Error("missing recipe C");
    const realServices = costingServices();
    await realServices.recipeCosting.recompute([recipeCRow.id]);

    const snapC = await readRecipeUndoSnapshot(ctx.db, recipeCRow.id);
    const lineCId = snapC?.sections[0]?.ingredients[0]?.id;
    if (!lineCId) throw new Error("missing line C");

    const mealC = await insertFieldsFixture(ctx.db, "meal", {
      date: "2027-01-05",
      mealType: "breakfast",
    });
    const prepC = await insertAndReturn(ctx.db, mealRecipe, {
      mealId: mealC.id,
      recipeId: recipeCRow.id,
      scale: 1,
      decisions: { [lineCId]: { productId: packCode } },
    });

    // Undo of B -> C must refuse while prepC explicitly picks pack for ingredient C!
    const refusedPick = await undoFoodEditReceipt(
      ctx.db,
      { subject, receiptId: relinkBC.receiptId },
      ctx.actor,
      realServices,
    );
    expect(refusedPick.status).toBe("refused");
    if (refusedPick.status !== "refused") throw new Error("expected refused");
    expect(
      refusedPick.conflicts.some(
        (c) => c.kind === "preparation_decision" && c.id === mealC.shortcode,
      ),
    ).toBe(true);

    // Clear the explicit product pick, then Undo B -> C with failing recalculation.
    await getDb(ctx.db)
      .update(mealRecipe)
      .set({ decisions: null })
      .where(eq(mealRecipe.id, prepC.id));

    const failingServices = {
      recipeCosting: {
        recompute: async () => {
          throw new Error("Synthetic outage on relink undo");
        },
        computeTotalsWithDecisions:
          realServices.recipeCosting.computeTotalsWithDecisions.bind(
            realServices.recipeCosting,
          ),
      },
    };
    const undoneBC = await undoFoodEditReceipt(
      ctx.db,
      { subject, receiptId: relinkBC.receiptId },
      ctx.actor,
      failingServices,
    );
    expect(undoneBC).toMatchObject({
      status: "undone",
      recalculation: { status: "pending", pendingRecipeCount: 1 },
    });

    // Status must stay on the consumed B -> C receipt (already_undone + pending), NOT fall back to active A -> B!
    const statusPending = await inspectLatestFoodEditUndo(ctx.db, subject);
    expect(statusPending).toMatchObject({
      status: "already_undone",
      receiptId: relinkBC.receiptId,
      recalculation: { status: "pending", pendingRecipeCount: 1 },
    });

    // Retry must find and recompute the stale recipe using C!
    const retried = await retryFoodEditRecalculation(
      ctx.db,
      subject,
      realServices,
    );
    expect(retried).toMatchObject({
      recomputedRecipes: 1,
      recalculation: { status: "fresh", pendingRecipeCount: 0 },
    });
  });

  it("ignores stale MealRecipe rows whose parent Recipe is soft-deleted", async () => {
    const grain = await insertFieldsFixture(ctx.db, "ingredient", {
      name: "Synthetic Deleted-Parent Grain",
    });
    const pack = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic Deleted-Parent Pack",
      ingredientId: grain.id,
      labelNutrition: {
        servingGrams: 100,
        nutrients: { kcal: 300 },
        source: null,
      },
    });
    const packCode = parseShortcodeFor("product", pack.shortcode);
    const subject = { kind: "product", productId: packCode } as const;

    const createdRecipe = await createRecipe(
      ctx.db,
      {
        name: "Synthetic Soon-Deleted Recipe",
        sections: [
          {
            name: "Main",
            ingredients: [
              {
                type: "ingredient",
                ingredientId: grain.shortcode,
                recipeId: null,
                amounts: [{ value: 100, unit: "g" }],
                rawLine: "100 g synthetic grain",
                optional: false,
              },
            ],
            instructions: [{ instruction: "Cook." }],
          },
        ],
      },
      ctx.actor,
    );
    const [recipeRow] = await getDb(ctx.db)
      .select({ id: recipe.id })
      .from(recipe)
      .where(eq(recipe.shortcode, createdRecipe.id));
    const snapshot = await readRecipeUndoSnapshot(ctx.db, recipeRow!.id);
    const lineId = snapshot!.sections[0]!.ingredients[0]!.id;

    const mealRow = await insertFieldsFixture(ctx.db, "meal", {
      date: "2027-01-10",
      mealType: "dinner",
    });
    await insertAndReturn(ctx.db, mealRecipe, {
      mealId: mealRow.id,
      recipeId: recipeRow!.id,
      scale: 1,
      decisions: { [lineId]: { productId: packCode } },
      decisionTotals: null,
      decisionTotalsComputedAt: null,
    });

    // Soft-delete the parent Recipe while leaving the stale MealRecipe row behind.
    await getDb(ctx.db)
      .update(recipe)
      .set({ deletedAt: new Date() })
      .where(eq(recipe.id, recipeRow!.id));

    await updateProduct(
      ctx.db,
      pack.id,
      {
        labelNutrition: {
          servingGrams: 100,
          nutrients: { kcal: 320 },
          source: null,
        },
      },
      ctx.actor,
    );

    const status = await inspectLatestFoodEditUndo(ctx.db, subject);
    expect(status).toMatchObject({
      status: "undoable",
      recalculation: {
        status: "fresh",
        pendingRecipeCount: 0,
        pendingMealRecipeCount: 0,
      },
    });
  });
});
