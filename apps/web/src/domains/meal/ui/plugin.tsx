import { lazy } from "react";

import {
  detailSlot,
  headerAction,
  listSlotsFrom,
  named,
} from "~/domains/plugin-helpers";
import { mealListRenderers } from "~/entity/display/list-renderers/meal";
import type { EntitySummaryComponent } from "~/entity/entity-detail/summary-contract";
import {
  registerEntityPluginPreloader,
  registerPreloadedDetailSummary,
} from "~/entity/plugin-loader-core";
import { defineEntityWebPlugin } from "~/entity/plugin-types";
import { implemented } from "~/entity/presentation-coverage";

const mealList = listSlotsFrom(() =>
  import("./list-slots").then((m) => m.mealListSlots),
);

let mealSummaryModule:
  | Promise<{ default: EntitySummaryComponent<"meal"> }>
  | undefined;

function loadMealSummary() {
  mealSummaryModule ??= named(import("./meal-summary"), "MealSummary")
    .then((module) => {
      registerPreloadedDetailSummary("meal", module.default);
      return module;
    })
    .catch((error: unknown) => {
      mealSummaryModule = undefined;
      throw error;
    });
  return mealSummaryModule;
}

registerEntityPluginPreloader("meal", loadMealSummary);

export const plugin = defineEntityWebPlugin("meal")({
  detailSlots: {
    composition: detailSlot(
      () => named(import("./slots"), "MealComposition"),
      undefined,
      "Recipes",
    ),
    nutrition: detailSlot(() => named(import("./slots"), "MealNutrition")),
  },
  listSlots: {
    calendar: mealList("calendar"),
    nutrition: mealList("nutrition"),
  },
  headerAction: headerAction<"meal">(() =>
    named(import("./slots"), "MealActions"),
  ),
  detailSummary: lazy(loadMealSummary),
  listRenderers: {
    "recipe-links": implemented(mealListRenderers["recipe-links"]),
  },
});
