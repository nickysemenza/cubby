import { fieldValueOf } from "@cubby/schemas/field-envelope";

import {
  detailSlot,
  headerAction,
  listSlotsFrom,
  named,
} from "~/domains/plugin-helpers";
import {
  defineEntityAction,
  lazyEntityActionModule,
} from "~/entity/actions/entity-action-definition";
import { recipeDetailFields } from "~/entity/display/detail-field-renderers/recipe";
import type { ListRenderer } from "~/entity/display/list-renderer-types";
import { recipeListRenderers } from "~/entity/display/list-renderers/recipe";
import { RecipeEditRedirect } from "~/entity/entity-detail/detail-edit-overrides";
import {
  type AnyEntityWebPlugin,
  defineEntityWebPlugin,
} from "~/entity/plugin-types";
import { implemented } from "~/entity/presentation-coverage";
import {
  RecipeSourceLink,
  sourceLabel,
} from "~/entity/presentation/recipe-source";
import { createCubbyColumnCollection } from "~/ui/data-ink/table/table-features";
import { NoneValue } from "~/ui/primitives/none-value";

import { useRecipeReportSetting } from "./recipe-workflow-state";

const recipeList = listSlotsFrom(() =>
  import("./recipe-insights").then((m) => m.recipeListSlots),
);

const slots = () => import("./slots");

const recipeActions = lazyEntityActionModule(
  () => import("./recipe-entity-actions"),
);

const recipeSourceRenderer: ListRenderer<"recipe"> = (helper) =>
  createCubbyColumnCollection((add) => {
    add(
      helper.accessor((row) => fieldValueOf(row.fields.source), {
        id: "source",
        header: "Source",
        meta: {
          className: "w-44",
        },
        cell: (info) => {
          const source = fieldValueOf(info.row.original.fields.source);
          if (!sourceLabel(source)) return <NoneValue />;
          return (
            <RecipeSourceLink
              source={source}
              text="host"
              onClick={(event) => event.stopPropagation()}
            />
          );
        },
      }),
    );
  });

export const plugin: AnyEntityWebPlugin = {
  ...defineEntityWebPlugin("recipe")({
    detailSlots: {
      workflow: detailSlot(() => named(slots(), "RecipeWorkflow")),
      nutrition: detailSlot<"recipe">(
        () => named(slots(), "RecipeNutrition"),
        undefined,
        () => named(slots(), "RecipeFoodHistory"),
      ),
    },
    headerAction: headerAction<"recipe">(() => named(slots(), "RecipeActions")),
    detailEditOverride: RecipeEditRedirect,
    useReportSetting: useRecipeReportSetting,
    detailFieldRenderers: {
      "recipe-source": implemented(recipeDetailFields["recipe-source"]),
    },
    listRenderers: {
      "recipe-source": implemented(recipeSourceRenderer),
      "estimate-cost": implemented(recipeListRenderers["estimate-cost"]),
      "estimate-kcal": implemented(recipeListRenderers["estimate-kcal"]),
    },
    entityActions: [
      defineEntityAction({
        verb: "duplicate",
        entities: ["recipe"],
        arity: "single",
        surfaces: ["row", "inspector", "detail"],
        group: "primary",
        priority: 100,
        ...recipeActions((m) => m.useDuplicateRecipeEntityAction),
      }),
    ],
  }),
  // Registered ahead of the recipe manifest's `insights` list slot view; fold
  // back into defineEntityWebPlugin("recipe") once the manifest declares it.
  listSlots: {
    insights: recipeList("insights"),
  },
};
