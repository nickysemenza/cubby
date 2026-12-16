import {
  NUTRITION_TOTALS_CALCULATION_VERSION,
  toStoredTotals,
} from "@cubby/schemas/nutrition";
import type { ShipmentEvidence } from "@cubby/schemas/shipment-evidence";
import { eq, inArray, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import { insertAndReturn } from "~/server/db/helpers/crud";
import {
  mealRecipe,
  qualitySnapshot,
  recipe,
  recipeSection,
  recipeSectionIngredient,
  recipeSectionIngredientOption,
  shipment,
  shipmentObservation,
  shipmentReadSnapshot,
} from "~/server/db/schema";
import { createIngredient } from "~/server/domains/ingredient/repo/crud";
import { MEAL_RECIPE_DECISION_TOTALS_COMPUTE } from "~/server/domains/meal/repo/decision-totals";
import { updateProduct } from "~/server/domains/product/repo/crud";
import { createRecipe } from "~/server/domains/recipe/repo/crud";
import { recordShipmentEvidence } from "~/server/domains/shipment/repo/evidence";
import {
  isDerivedSink,
  type DerivedComputes,
} from "~/server/generic/derived/repo/compute";
import { enumerateStaleRecipeTotals } from "~/server/generic/derived/repo/rebuild";
import { fixtureComputes } from "~/server/testing/derived-refresh";
import {
  createProductFixture,
  makeProductInput,
} from "~/server/testing/repo.fixtures";
import { derivedComputes } from "~/server/workflows/derived-computes";

import { refreshDerivedForWrite } from "./refresh";

const SHIPMENT_TARGETS = ["shipment.eventSummary", "shipment.dataQuality"];

const packet = (number: string, days: string[]): ShipmentEvidence => ({
  shipmentId: null,
  sourceShipmentKey: number,
  distinctPackageEvidence: null,
  carrierId: null,
  carrierName: "Synthetic Parcel Carrier",
  trackingNumber: number,
  extraTrackingNumbers: [],
  purpose: "incoming",
  observations: days.map((day) => ({
    sourceEventKey: `scan-${day}`,
    kind: "carrier_possession",
    timeBasis: "stated_event",
    time: { kind: "instant", value: `${day}T19:00:00Z` },
    rawStatus: "Synthetic scan",
    location: null,
    carrierId: null,
    carrierName: "Synthetic Parcel Carrier",
    trackingNumber: number,
  })),
});

describe("targeted derived refresh", () => {
  const ctx = withTestDb();

  const recordShipment = async (number: string, days: string[]) => {
    const { shipmentIds } = await recordShipmentEvidence(
      ctx.db,
      {
        source: {
          kind: "tracking_page",
          url: "https://tracking.example/package",
          externalKey: `synthetic-${number}`,
          capturedAt: "2026-06-06T09:00:00Z",
          content: `Synthetic tracking evidence ${number}`,
        },
        purchaseId: null,
        shipments: [packet(number, days)],
      },
      ctx.actor,
    );
    const [row] = await getDb(ctx.db)
      .select({ id: shipment.id })
      .from(shipment)
      .where(eq(shipment.shortcode, shipmentIds[0]!));
    const observations = await getDb(ctx.db)
      .select({
        id: shipmentObservation.id,
        key: shipmentObservation.sourceEventKey,
      })
      .from(shipmentObservation)
      .where(eq(shipmentObservation.shipmentId, row!.id));
    return {
      id: row!.id,
      observations: new Map(observations.map((entry) => [entry.key, entry.id])),
    };
  };

  /** Drop the published snapshots, so only the refresh under test can write them. */
  const clearSnapshots = async (ids: string[]) => {
    await getDb(ctx.db)
      .delete(shipmentReadSnapshot)
      .where(inArray(shipmentReadSnapshot.entityId, ids));
    await getDb(ctx.db)
      .delete(qualitySnapshot)
      .where(inArray(qualitySnapshot.entityId, ids));
  };

  const summaries = async (ids: string[]) =>
    new Map(
      (
        await getDb(ctx.db)
          .select({
            id: shipmentReadSnapshot.entityId,
            summary: shipmentReadSnapshot.eventSummary,
          })
          .from(shipmentReadSnapshot)
          .where(inArray(shipmentReadSnapshot.entityId, ids))
      ).map((row) => [row.id, row.summary]),
    );

  const qualityIds = async (ids: string[]) =>
    (
      await getDb(ctx.db)
        .select({ id: qualitySnapshot.entityId })
        .from(qualitySnapshot)
        .where(inArray(qualitySnapshot.entityId, ids))
    ).map((row) => row.id);

  it("refreshes only the Shipments an observation write reaches, including its previous Shipment", async () => {
    const first = await recordShipment("SYNTH-PKG-0001", [
      "2026-06-02",
      "2026-06-03",
    ]);
    const second = await recordShipment("SYNTH-PKG-0002", ["2026-06-04"]);
    const ids = [first.id, second.id];
    const movedId = first.observations.get("scan-2026-06-03")!;
    await clearSnapshots(ids);

    const created = await refreshDerivedForWrite(ctx.db, derivedComputes, [
      {
        table: "ShipmentObservation",
        ids: [movedId],
        columns: ["event", "shipmentId", "supersededById"],
        created: true,
      },
    ]);
    expect(created.refreshed).toBeGreaterThan(0);
    for (const target of SHIPMENT_TARGETS)
      expect(created.broad).not.toContain(target);
    expect((await summaries(ids)).get(first.id)).toMatchObject({
      eventCount: 2,
      firstEventDate: "2026-06-02",
      lastEventDate: "2026-06-03",
    });
    expect(await qualityIds(ids)).toEqual([first.id]);

    await getDb(ctx.db)
      .update(shipmentObservation)
      .set({ shipmentId: second.id })
      .where(eq(shipmentObservation.id, movedId));
    await clearSnapshots(ids);

    const moved = await refreshDerivedForWrite(ctx.db, derivedComputes, [
      {
        table: "ShipmentObservation",
        ids: [movedId],
        columns: ["shipmentId"],
        previous: { shipmentId: [first.id] },
      },
    ]);
    for (const target of SHIPMENT_TARGETS)
      expect(moved.broad).not.toContain(target);
    const after = await summaries(ids);
    expect(after.get(first.id)).toMatchObject({
      eventCount: 1,
      lastEventDate: "2026-06-02",
    });
    expect(after.get(second.id)).toMatchObject({
      eventCount: 2,
      firstEventDate: "2026-06-03",
      lastEventDate: "2026-06-04",
    });
    expect((await qualityIds(ids)).sort()).toEqual([...ids].sort());
  });

  it("refreshes a published older calculation once through the normal catch-up sink", async () => {
    const ingredient = await createIngredient(
      ctx.db,
      { name: "Synthetic peas" },
      ctx.actor,
    );
    const dish = await createRecipe(
      ctx.db,
      {
        name: "Synthetic pea soup",
        sections: [
          {
            name: "Main",
            ingredients: [
              {
                type: "ingredient",
                ingredientId: ingredient.id,
                recipeId: null,
                amounts: [{ value: 80, unit: "g" }],
              },
            ],
          },
        ],
      },
      ctx.actor,
    );
    const db = getDb(ctx.db);
    const [row] = await db
      .select({ id: recipe.id })
      .from(recipe)
      .where(eq(recipe.shortcode, dish.id));
    const id = row!.id;
    const sink = derivedComputes["recipe.totals"]!;
    if (!isDerivedSink(sink)) throw new Error("Missing recipe sink");
    const publish = async () =>
      sink.publish(ctx.db, [id], await sink.prepare(ctx.db, [id]), 0);
    await publish();
    await db
      .update(recipe)
      .set({
        totals: sql`jsonb_set(${recipe.totals}, '{calculationVersion}', '1'::jsonb)`,
      })
      .where(eq(recipe.id, id));
    const pending = () => enumerateStaleRecipeTotals(ctx.db, null, 20);
    expect(await pending()).toContain(id);
    await publish();
    const [updated] = await db
      .select({ totals: recipe.totals })
      .from(recipe)
      .where(eq(recipe.id, id));
    expect(updated?.totals?.calculationVersion).toBe(
      NUTRITION_TOTALS_CALCULATION_VERSION,
    );
    expect(await pending()).not.toContain(id);
  });

  it("refreshes an option-only product through a shared subrecipe, including the inverse write", async () => {
    const primary = await createIngredient(
      ctx.db,
      { name: "Synthetic flakes" },
      ctx.actor,
    );
    const option = await createIngredient(
      ctx.db,
      { name: "Synthetic oats" },
      ctx.actor,
    );
    const labelNutrition = {
      servingGrams: 40,
      nutrients: { kcal: 100 },
      source: null,
    };
    const food = await createProductFixture(
      ctx.db,
      makeProductInput({
        name: "Synthetic rolled oats",
        ingredientId: option.id,
        labelNutrition,
      }),
      ctx.actor,
    );
    const child = await createRecipe(
      ctx.db,
      {
        name: "Synthetic base",
        sections: [
          {
            name: "Main",
            ingredients: [
              {
                type: "ingredient",
                ingredientId: primary.id,
                recipeId: null,
                amounts: [{ value: 40, unit: "g" }],
                options: [
                  {
                    type: "ingredient",
                    ingredientId: option.id,
                    amounts: [{ value: 40, unit: "g" }],
                  },
                ],
              },
            ],
          },
        ],
      },
      ctx.actor,
    );
    const parents = await Promise.all(
      ["A", "B"].map((name) =>
        createRecipe(
          ctx.db,
          {
            name: `Synthetic parent ${name}`,
            sections: [
              {
                name: "Main",
                ingredients: [
                  {
                    type: "recipe",
                    recipeId: child.id,
                    ingredientId: null,
                    amounts: [{ value: 1, unit: "batch" }],
                  },
                ],
              },
            ],
          },
          ctx.actor,
        ),
      ),
    );
    const codes = [child.id, ...parents.map(({ id }) => id)];
    const current = () =>
      getDb(ctx.db)
        .select({ id: recipe.id, totals: recipe.totals })
        .from(recipe)
        .where(inArray(recipe.shortcode, codes))
        .orderBy(recipe.id);
    const ids = (await current()).map(({ id }) => id);
    const sink = derivedComputes["recipe.totals"]!;
    if (!isDerivedSink(sink)) throw new Error("Missing recipe sink");
    await sink.publish(ctx.db, ids, await sink.prepare(ctx.db, ids), 0);
    const before = await current();
    const childId = (
      await getDb(ctx.db)
        .select({ id: recipe.id })
        .from(recipe)
        .where(eq(recipe.shortcode, child.id))
    )[0]!.id;
    const [line] = await getDb(ctx.db)
      .select({ id: recipeSectionIngredient.id })
      .from(recipeSectionIngredient)
      .innerJoin(
        recipeSection,
        eq(recipeSection.id, recipeSectionIngredient.recipeSectionId),
      )
      .where(eq(recipeSection.recipeId, childId));
    const meal = await insertFieldsFixture(ctx.db, "meal", {
      date: "2026-01-01",
    });
    const occurrence = await insertAndReturn(ctx.db, mealRecipe, {
      mealId: meal.id,
      recipeId: childId,
      scale: 1,
      decisions: { [line!.id]: { optionIndex: 1 } },
    });
    const decisionSink = derivedComputes[MEAL_RECIPE_DECISION_TOTALS_COMPUTE]!;
    if (!isDerivedSink(decisionSink))
      throw new Error("Missing meal decision sink");
    const publishDecision = async () => {
      const selected = [occurrence.id];
      await decisionSink.publish(
        ctx.db,
        selected,
        await decisionSink.prepare(ctx.db, selected),
        0,
      );
      const [stored] = await getDb(ctx.db)
        .select({ totals: mealRecipe.decisionTotals })
        .from(mealRecipe)
        .where(eq(mealRecipe.id, occurrence.id));
      return stored?.totals?.nutrition.kcal;
    };
    expect(await publishDecision()).toMatchObject({ lower: 100 });
    const refresh = async () => {
      const reached = new Set<string>();
      const computes: DerivedComputes = {
        ...fixtureComputes,
        "recipe.totals": {
          ...sink,
          prepare: async (db, keys) => {
            for (const id of keys) reached.add(id);
            return sink.prepare(db, keys);
          },
        },
      };
      await refreshDerivedForWrite(ctx.db, computes, [
        {
          table: "Product",
          ids: [food.entityId],
          columns: ["labelNutrition"],
        },
      ]);
      expect(reached).toEqual(new Set(ids));
      const incremental = await current();
      const expected = (await sink.prepare(ctx.db, ids)) as Map<
        string,
        Parameters<typeof toStoredTotals>[0]
      >;
      expect(incremental.map(({ id, totals }) => [id, totals])).toEqual(
        ids.map((id) => [id, toStoredTotals(expected.get(id)!)]),
      );
      return incremental;
    };
    await updateProduct(
      ctx.db,
      food.entityId,
      {
        labelNutrition: { ...labelNutrition, nutrients: { kcal: 145 } },
      },
      ctx.actor,
    );
    // Default recipes keep the authored primary. The occurrence picked oats.
    expect(await refresh()).toEqual(before);
    expect(await publishDecision()).toMatchObject({ lower: 145 });
    await updateProduct(ctx.db, food.entityId, { labelNutrition }, ctx.actor);
    expect(await refresh()).toEqual(before);
    expect(await publishDecision()).toMatchObject({ lower: 100 });
  });

  it("closes alternating option and primary sub-recipe self-dependencies to a fixed point", async () => {
    const baseIng = await createIngredient(
      ctx.db,
      { name: "Synthetic Salt" },
      ctx.actor,
    );
    const childA = await createRecipe(
      ctx.db,
      {
        name: "Synthetic Sauce A",
        sections: [
          {
            name: "Main",
            ingredients: [
              {
                type: "ingredient",
                ingredientId: baseIng.id,
                recipeId: null,
                amounts: [{ value: 10, unit: "g" }],
              },
            ],
          },
        ],
      },
      ctx.actor,
    );
    const midB = await createRecipe(
      ctx.db,
      {
        name: "Synthetic Filling B",
        sections: [
          {
            name: "Main",
            ingredients: [
              {
                type: "ingredient",
                ingredientId: baseIng.id,
                recipeId: null,
                amounts: [{ value: 20, unit: "g" }],
                options: [
                  {
                    type: "recipe",
                    recipeId: childA.id,
                    amounts: [{ value: 1, unit: "batch" }],
                  },
                ],
              },
            ],
          },
        ],
      },
      ctx.actor,
    );
    const parentC = await createRecipe(
      ctx.db,
      {
        name: "Synthetic Dish C",
        sections: [
          {
            name: "Main",
            ingredients: [
              {
                type: "recipe",
                ingredientId: null,
                recipeId: midB.id,
                amounts: [{ value: 1, unit: "batch" }],
              },
            ],
          },
        ],
      },
      ctx.actor,
    );

    const [aRow, bRow, cRow] = await Promise.all([
      getDb(ctx.db)
        .select({ id: recipe.id })
        .from(recipe)
        .where(eq(recipe.shortcode, childA.id)),
      getDb(ctx.db)
        .select({ id: recipe.id })
        .from(recipe)
        .where(eq(recipe.shortcode, midB.id)),
      getDb(ctx.db)
        .select({ id: recipe.id })
        .from(recipe)
        .where(eq(recipe.shortcode, parentC.id)),
    ]);
    const aId = aRow[0]!.id;
    const bId = bRow[0]!.id;
    const cId = cRow[0]!.id;

    // Sanity check graph structure: A is option in B, B is primary in C.
    const [bSec] = await getDb(ctx.db)
      .select({ id: recipeSection.id })
      .from(recipeSection)
      .where(eq(recipeSection.recipeId, bId));
    const [bLine] = await getDb(ctx.db)
      .select({ id: recipeSectionIngredient.id })
      .from(recipeSectionIngredient)
      .where(eq(recipeSectionIngredient.recipeSectionId, bSec!.id));
    const [bOpt] = await getDb(ctx.db)
      .select({ subRecipeId: recipeSectionIngredientOption.subRecipeId })
      .from(recipeSectionIngredientOption)
      .where(
        eq(recipeSectionIngredientOption.recipeSectionIngredientId, bLine!.id),
      );
    expect(bOpt?.subRecipeId).toBe(aId);

    const refreshedTotals: string[] = [];
    const baseTotals = derivedComputes["recipe.totals"]!;
    const trackingComputes: DerivedComputes = {
      ...derivedComputes,
      "recipe.totals": isDerivedSink(baseTotals)
        ? {
            ...baseTotals,
            prepare: async (db, ids) => {
              refreshedTotals.push(...ids);
              return baseTotals.prepare(db, ids);
            },
          }
        : async (db, ids) => {
            refreshedTotals.push(...ids);
            return baseTotals(db, ids);
          },
    };

    await refreshDerivedForWrite(ctx.db, trackingComputes, [
      {
        table: "Recipe",
        columns: ["yield"],
        ids: [aId],
        previous: {},
        created: false,
      },
    ]);

    expect(new Set(refreshedTotals)).toEqual(new Set([aId, bId, cId]));
  });
});
