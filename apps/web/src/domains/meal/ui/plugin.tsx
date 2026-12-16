import { lazy } from "react";

import {
  detailSlot,
  headerAction,
  listSlotsFrom,
  named,
} from "~/domains/plugin-helpers";
import { mealListRenderers } from "~/entity/display/list-renderers/meal";
import { defineEntityWebPlugin } from "~/entity/plugin-types";
import { implemented } from "~/entity/presentation-coverage";

const mealList = listSlotsFrom(() =>
  import("./list-slots").then((m) => m.mealListSlots),
);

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
  detailSummary: lazy(() => named(import("./meal-summary"), "MealSummary")),
  listRenderers: {
    "recipe-links": implemented(mealListRenderers["recipe-links"]),
  },
});
