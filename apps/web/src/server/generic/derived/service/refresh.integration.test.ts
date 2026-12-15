import { NUTRITION_TOTALS_CALCULATION_VERSION } from "@cubby/schemas/nutrition";
import type { ShipmentEvidence } from "@cubby/schemas/shipment-evidence";
import { eq, inArray, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { getDb } from "~/server/db/helpers/core";
import {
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
import { createRecipe } from "~/server/domains/recipe/repo/crud";
import { recordShipmentEvidence } from "~/server/domains/shipment/repo/evidence";
import {
  isDerivedSink,
  type DerivedComputes,
} from "~/server/generic/derived/repo/compute";
import { enumerateStaleRecipeTotals } from "~/server/generic/derived/repo/rebuild";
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
