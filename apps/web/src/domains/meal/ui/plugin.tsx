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

const slots = () => import("./slots");

export const plugin = defineEntityWebPlugin("meal")({
  detailSlots: {
    composition: detailSlot<"meal">(
      () => named(slots(), "MealComposition"),
      undefined,
      undefined,
      () => named(slots(), "AddLeftovers"),
    ),
    nutrition: detailSlot(() => named(slots(), "MealNutrition")),
  },
  listSlots: {
    calendar: mealList("calendar"),
    nutrition: mealList("nutrition"),
  },
  headerAction: headerAction<"meal">(() => named(slots(), "MealActions")),
  listRenderers: {
    "recipe-links": implemented(mealListRenderers["recipe-links"]),
  },
});
