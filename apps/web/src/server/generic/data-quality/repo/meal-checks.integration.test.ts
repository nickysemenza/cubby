import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { saveMealFoods } from "~/server/domains/meal/repo/food";

import { mealChecks } from "./checks/meal";

describe("meal nutrition quality", () => {
  const ctx = withTestDb();
  it("distinguishes missing calories, measured zeros and inconsistent portions", async () => {
    const person = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic eater",
      kind: "member",
    });
    const meals = await Promise.all(
      ["Water", "Toast", "Soup", "Skipped"].map((name) =>
        insertFieldsFixture(ctx.db, "meal", { date: "2026-04-02", name }),
      ),
    );
    const food = (index: number) => ({
      mealId: parseShortcodeFor("meal", meals[index]!.shortcode),
      ledgerPartyId: parseShortcodeFor("ledgerParty", person.shortcode),
      sourceKind: "manual" as const,
      name: "Synthetic portion",
      isEstimate: false,
    });
    await saveMealFoods(
      ctx.db,
      [
        { ...food(0), nutrients: { kcal: 0, sodium: 0 } },
        { ...food(1), nutrients: { protein: 4 } },
        {
          ...food(2),
          nutrients: { kcal: 15, sodium: 12000 },
          amount: { unit: "g", value: 10 },
        },
        { ...food(3), nutrients: { kcal: 0, fat: 4 }, intakeIntent: "skipped" },
      ],
      ctx.actor,
    );
    const results = await mealChecks.evaluate(
      ctx.db,
      meals.map((m) => m.id),
    );
    expect(
      meals.map((m) => {
        const checks = results.find((r) => r.id === m.id)?.checks;
        return [
          checks?.meal_food_calories_missing,
          checks?.meal_food_nutrition_conflict,
        ];
      }),
    ).toEqual([
      ["pass", "pass"],
      ["gap", "pass"],
      ["pass", "gap"],
      ["not_applicable", "not_applicable"],
    ]);
  });
});
