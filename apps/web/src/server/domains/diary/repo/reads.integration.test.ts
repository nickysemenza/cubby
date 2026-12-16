import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { createIntakeClock } from "~/lib/meal-intake";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { insertAndReturn } from "~/server/db/helpers/crud";
import { amountToColumns } from "~/server/db/helpers/transform";
import { mealFoodEntry } from "~/server/db/schema";
import {
  findCombinations,
  rankFoodSuggestions,
  summarizeHistory,
} from "~/server/domains/diary/service/diary.service";
import { findOrCreateVendor } from "~/server/domains/vendor/repo/vendor";

import {
  readFoodHistoryRows,
  readPersonFoodRows,
  readStockCounts,
} from "./reads";

describe("diary personalization reads", () => {
  const ctx = withTestDb();

  it("ranks a person's repeated foods and summarizes product history", async () => {
    const party = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Reader",
      kind: "member",
    });
    const partyCode = parseShortcodeFor("ledgerParty", party.shortcode);
    const yogurt = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic yogurt",
      brandId: await findOrCreateVendor(ctx.db, "Diary fixture"),
    });
    const yogurtCode = parseShortcodeFor("product", yogurt.shortcode);
    const days = ["2024-05-01", "2024-05-02", "2024-05-03"];
    for (const date of days) {
      const breakfast = await insertFieldsFixture(ctx.db, "meal", {
        date,
        mealType: "breakfast",
      });
      await insertAndReturn(ctx.db, mealFoodEntry, {
        mealId: breakfast.id,
        ledgerPartyId: party.id,
        sourceKind: "product",
        productId: yogurt.id,
        ...amountToColumns({ value: 150, unit: "g" }),
        intakeIntent: "logged",
      });
      await insertAndReturn(ctx.db, mealFoodEntry, {
        mealId: breakfast.id,
        ledgerPartyId: party.id,
        sourceKind: "manual",
        name: "Berries",
        nutrients: { kcal: date === days[2] ? 70 : 40 },
        ...amountToColumns({ value: date === days[2] ? 140 : 80, unit: "g" }),
        intakeIntent: "logged",
      });
      await insertAndReturn(ctx.db, mealFoodEntry, {
        mealId: breakfast.id,
        ledgerPartyId: party.id,
        sourceKind: "manual",
        name: "Quick Add",
        nutrients: { kcal: 50 },
        intakeIntent: "logged",
      });
    }
    const clock = createIntakeClock(new Date("2024-05-04T18:00:00Z"));
    const rows = await readPersonFoodRows(ctx.db, {
      ledgerPartyId: party.id,
      from: "2024-04-01",
      to: "2024-05-04",
      clock,
    });
    expect(rows).toHaveLength(9);

    const foods = rankFoodSuggestions({
      rows,
      ledgerPartyId: partyCode,
      mealType: "breakfast",
      date: "2024-05-04",
      limit: 5,
      stock: () => null,
    });
    expect(foods.map((food) => food.name).toSorted()).toEqual([
      "Berries",
      "Synthetic yogurt",
    ]);
    expect(foods[0]).toMatchObject({ reason: "frequent", timesInMealType: 3 });
    expect(foods.find((food) => food.name === "Berries")?.draft).toMatchObject({
      amount: { value: 140, unit: "g" },
      nutrients: { kcal: 70 },
    });
    const combos = findCombinations({
      rows,
      ledgerPartyId: partyCode,
      mealType: "breakfast",
      date: "2024-05-04",
    });
    expect(combos).toHaveLength(1);
    expect(combos[0]!.drafts).toHaveLength(2);

    const stock = await readStockCounts(ctx.db, {
      productIds: [yogurtCode],
      ingredientIds: [],
    });
    expect(stock.byProduct.get(yogurtCode) ?? 0).toBe(0);

    const history = await readFoodHistoryRows(ctx.db, {
      subject: { kind: "product", productId: yogurtCode },
      from: "2024-04-01",
      to: "2024-05-04",
      clock,
    });
    expect(history.name).toBe("Synthetic yogurt");
    const [person] = summarizeHistory({
      rows: history.rows,
      windowDays: 28,
      entriesPerPerson: 2,
    });
    expect(person).toMatchObject({
      timesEaten: 3,
      firstEatenOn: "2024-05-01",
      lastEatenOn: "2024-05-03",
      typicalAmount: { value: 150, unit: "g" },
      perWeek: 0.75,
      truncated: true,
    });
  });
});
