import { diaryLogInput } from "@cubby/schemas/diary";
import { testShortcode } from "@cubby/schemas/testing";
import { and, eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { getDb, withTransaction } from "~/server/db/helpers/core";
import { meal, mealFoodEntry } from "~/server/db/schema";

import { logDiaryFoodsTx } from "./move";

describe("logging in a meal slot", () => {
  const ctx = withTestDb();
  it("rolls back an invalid batch, reuses one meal and refuses ambiguous destinations", async () => {
    const db = getDb(ctx.db);
    const party = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Diary tester",
      kind: "member",
    });
    const slot = { date: "2024-07-22", mealType: "lunch" } as const;
    const serving = {
      ledgerPartyId: party.shortcode,
      sourceKind: "manual",
      name: "Toast",
      nutrients: { kcal: 90 },
      amount: null,
      isEstimate: false,
    };
    const log = (entries: unknown[], intakeIntent?: "planned" | "logged") => {
      const input = diaryLogInput.parse({ ...slot, entries, intakeIntent });
      return withTransaction(ctx.db, (tx) =>
        logDiaryFoodsTx(tx, input, ctx.actor),
      );
    };
    const meals = () =>
      db
        .select()
        .from(meal)
        .where(and(eq(meal.date, slot.date), eq(meal.mealType, slot.mealType)));
    await expect(
      log([
        serving,
        { ...serving, ledgerPartyId: testShortcode("ledgerParty", "PTY-8XXX") },
      ]),
    ).rejects.toThrow(/not found|not exist|unknown|invalid|resolve/i);
    expect(await meals()).toHaveLength(0);
    const first = await log([serving], "planned");
    expect(await log([serving], "logged")).toEqual(first);
    const rows = await meals();
    expect(rows).toHaveLength(1);
    const foods = await db
      .select({ intent: mealFoodEntry.intakeIntent })
      .from(mealFoodEntry)
      .where(eq(mealFoodEntry.mealId, rows[0]!.id));
    expect(
      foods
        .map((row) => row.intent)
        .toSorted((a, b) => String(a).localeCompare(String(b))),
    ).toEqual(["logged", "planned"]);
    await insertFieldsFixture(ctx.db, "meal", slot);
    await expect(log([serving])).rejects.toThrow(/choose a meal/i);
  });
});
