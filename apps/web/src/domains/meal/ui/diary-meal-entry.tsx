import type { DisplayImageSummary } from "@cubby/schemas/display-images";
import { fieldValueOf } from "@cubby/schemas/field-envelope";
import type {
  LedgerPartyShortcode,
  RecipeShortcode,
} from "@cubby/schemas/identifiers";
import type {
  MealNutritionFood,
  MealNutritionPerson,
} from "@cubby/schemas/meal";
import {
  MEAL_KIND_LABELS,
  MEAL_TYPE_LABELS,
  type MealKind,
} from "@cubby/schemas/meal-classification";
import { hasKnownEstimate } from "@cubby/schemas/nutrition";
import { useMutation } from "@tanstack/react-query";
import { cn } from "cn";
import { createElement, useState } from "react";
import { toast } from "sonner";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { ShortcodeProse } from "~/entity/prose/shortcode-prose";
import { meal } from "~/integrations/tanstack-query/generated/domains/meal.gen";
import { AddIcon } from "~/ui/icons/add.gen";
import { AdjustIcon } from "~/ui/icons/adjust.gen";
import { DeleteIcon } from "~/ui/icons/delete.gen";
import { EditIcon } from "~/ui/icons/edit.gen";
import { PeopleIcon } from "~/ui/icons/people.gen";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import { Disclosure } from "~/ui/surfaces/disclosure";
import { Row } from "~/ui/surfaces/row";

import {
  DiaryEntryReview,
  type DiaryEntryReviewRequest,
} from "./diary-entry-review";
import {
  DIARY_STATUS_LABELS,
  diaryFoodKey,
  mealSlotDisplayName,
  resolveFoodStatus,
  type DiaryFoodStatus,
} from "./diary-model";
import { foodNutritionSource, FoodAmountReadout } from "./food-amount-editor";
import {
  FoodEvidence,
  isEatenFood,
  MealFoodSource,
  MealMacroInline,
  MeasureFigures,
} from "./meal-contributions";
import { MealNutritionEstimates } from "./meal-nutrition";
import { mealTypeIcon } from "./meal-options";
import { MealPhotos, picturesOf } from "./meal-photos";
import { useInvalidateMeals } from "./use-meal-mutations";

type RecipeFood = Extract<MealNutritionFood, { sourceKind: "recipe" }>;
export type DirectFood = Exclude<MealNutritionFood, { sourceKind: "recipe" }>;
export type DiaryEater = { id: LedgerPartyShortcode; name: string };

/** What a diary entry can do to a portion; the diary owns the dialogs. */
export interface DiaryFoodActions {
  onEdit: (food: MealNutritionFood, eater: DiaryEater) => void;
  onTransfer: (
    food: MealNutritionFood,
    eater: DiaryEater,
    action: "move" | "copy",
  ) => void;
  onRemove: (food: DirectFood) => void;
  onCopyToEater: (food: DirectFood, eater: DiaryEater) => void;
  onBalance: (food: RecipeFood) => void;
}

const STATUS_VARIANTS = {
  planned: "info",
  assumed: "outline",
  skipped: "warning",
  logged: "secondary",
} as const satisfies Record<DiaryFoodStatus, string>;

const INTENT_LABELS = {
  logged: "Eaten",
  planned: "Planned",
  skipped: "Skipped",
} as const;

const INTENTS = ["logged", "planned", "skipped"] as const;

function sourceEstimateCopy(food: MealNutritionFood): string {
  switch (food.sourceKind) {
    case "product":
      return food.isEstimate
        ? "Logged as a rough estimate; totals follow the product’s current nutrition and unit mappings."
        : "Entered amount stays fixed; nutrition follows the product’s current label and USDA mappings.";
    case "ingredient":
      return food.isEstimate
        ? "Logged as a rough estimate; totals follow the ingredient’s linked products."
        : "Entered amount stays fixed; nutrition follows the ingredient’s linked products.";
    case "recipe":
      return "Entered portion stays fixed; nutrition follows the recipe and preparation yield.";
    case "manual":
      return food.isEstimate
        ? "Nutrition was entered directly as a rough estimate."
        : "Nutrition was entered directly for this serving.";
  }
}

/** One dish of the meal however many people ate it. */
const dishKey = (food: MealNutritionFood): string => {
  switch (food.sourceKind) {
    case "recipe":
      return `recipe:${food.mealRecipeId}`;
    case "product":
      return `product:${food.productId}`;
    case "ingredient":
      return `ingredient:${food.ingredientId}`;
    case "manual":
      return `manual:${food.name.trim().toLowerCase()}`;
  }
};

function PortionDetails({
  food,
  eater,
  partner,
  actions,
  onReview,
}: {
  food: MealNutritionFood;
  eater: DiaryEater;
  partner: DiaryEater | null;
  actions: DiaryFoodActions;
  onReview: (request: DiaryEntryReviewRequest) => void;
}) {
  const invalidate = useInvalidateMeals();
  const update = useMutation(
    meal.setIntakeIntent.mutationOptions({
      onSuccess: invalidate,
      onError: () => toast.error("Couldn’t update this portion. Try again."),
    }),
  );
  const status = resolveFoodStatus(food);
  return (
    <div className="flex flex-col gap-2.5 pt-1 pb-2 text-xs">
      <Row gap="xs" wrap>
        {INTENTS.map((intent) => (
          <Button
            key={intent}
            size="xs"
            variant={status === intent ? "secondary" : "outline"}
            aria-pressed={status === intent}
            disabled={update.isPending || status === intent}
            onClick={() =>
              update.mutate(
                food.sourceKind === "recipe"
                  ? {
                      entryKind: "recipePortion",
                      mealId: food.meal.id,
                      mealRecipeId: food.mealRecipeId,
                      ledgerPartyId: eater.id,
                      intakeIntent: intent,
                    }
                  : {
                      entryKind: "food",
                      mealId: food.meal.id,
                      id: food.id,
                      intakeIntent: intent,
                    },
              )
            }
          >
            {INTENT_LABELS[intent]}
          </Button>
        ))}
        <Button
          type="button"
          size="xs"
          variant="outline"
          onClick={() => actions.onTransfer(food, eater, "move")}
        >
          Move
        </Button>
        {food.sourceKind !== "recipe" ? (
          <>
            {food.sourceKind === "manual" ? (
              <Button
                type="button"
                size="xs"
                variant="outline"
                onClick={() => onReview({ kind: "relink", food, eater })}
              >
                Link to a food
              </Button>
            ) : null}
            <Button
              type="button"
              size="xs"
              variant="outline"
              onClick={() =>
                onReview({ kind: "resolveDuplicates", food, eater })
              }
            >
              Review duplicates
            </Button>
            <Button
              type="button"
              size="xs"
              variant="outline"
              onClick={() => actions.onTransfer(food, eater, "copy")}
            >
              Copy
            </Button>
            {partner ? (
              <Button
                type="button"
                size="xs"
                variant="outline"
                onClick={() => actions.onCopyToEater(food, partner)}
              >
                <PeopleIcon className="size-3" />
                Log for {partner.name} too
              </Button>
            ) : null}
            <Button
              type="button"
              size="xs"
              variant="ghost"
              onClick={() => actions.onRemove(food)}
            >
              <DeleteIcon className="size-3" />
              Remove
            </Button>
          </>
        ) : null}
      </Row>
      <Description size="xs">
        {food.nutritionProvenance ? (
          <span className="block font-medium">
            <ShortcodeProse>
              {foodNutritionSource(food.nutritionProvenance)}
            </ShortcodeProse>
          </span>
        ) : null}
        {sourceEstimateCopy(food)}
        {food.intakeSource === "planned_elapsed"
          ? " Counted as eaten after the meal’s usual time. Change the status above if needed."
          : food.intakeSource === "legacy_inferred"
            ? " Meal timing determines the status of this older entry."
            : null}
      </Description>
      {food.amount && !hasKnownEstimate(food.totals.nutrition.kcal) ? (
        <Description size="xs">
          Calories unavailable for this amount.
        </Description>
      ) : null}
      <FoodEvidence food={food} measure="kcal" />
      <MealNutritionEstimates totals={food.totals} />
    </div>
  );
}

function Portion({
  food,
  eater,
  partner,
  showEater,
  showFigures,
  actions,
  onReview,
}: {
  food: MealNutritionFood;
  eater: DiaryEater;
  partner: DiaryEater | null;
  showEater: boolean;
  showFigures: boolean;
  actions: DiaryFoodActions;
  onReview: (request: DiaryEntryReviewRequest) => void;
}) {
  const status = resolveFoodStatus(food);
  return (
    <div className="min-w-0">
      <div className="flex items-start justify-between gap-2">
        <div
          className={cn(
            "grid min-w-0 flex-1 gap-x-3 gap-y-0.5",
            showEater && "sm:grid-cols-[6rem_minmax(0,1fr)]",
          )}
        >
          {showEater ? (
            <span className="min-w-0 pt-px text-xs font-medium break-words text-foreground">
              {eater.name}
            </span>
          ) : null}
          <div className="min-w-0">
            <Row align="baseline" gap="xs" wrap>
              <FoodAmountReadout amount={food.amount} estimate={food} />
              {status !== "logged" ? (
                <Badge variant={STATUS_VARIANTS[status]} size="xs">
                  {DIARY_STATUS_LABELS[status]}
                </Badge>
              ) : null}
            </Row>
            {showFigures ? (
              <p className="m-0 font-mono text-2xs text-muted-foreground tabular-nums">
                <MealMacroInline
                  nutrition={food.totals.nutrition}
                  cost={food.totals.cost}
                  rough={food.isEstimate}
                />
              </p>
            ) : null}
          </div>
        </div>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          className="size-11 text-muted-foreground hover:text-foreground sm:size-7"
          aria-label={`Edit ${food.name} portion for ${eater.name}`}
          onClick={() => actions.onEdit(food, eater)}
        >
          <EditIcon className="size-3.5" />
        </Button>
      </div>
      <Disclosure
        summary={
          <span className="text-2xs font-normal text-muted-foreground">
            Sources and actions
            {showEater ? (
              <span className="sr-only"> for {eater.name}</span>
            ) : null}
          </span>
        }
        keepFolded
      >
        <PortionDetails
          food={food}
          eater={eater}
          partner={partner}
          actions={actions}
          onReview={onReview}
        />
      </Disclosure>
    </div>
  );
}

/** One eater's totals for the meal: what they ate, then what is still planned. */
function EaterTotals({
  eater,
  summary,
  foods,
  showEater,
}: {
  eater: DiaryEater;
  summary: MealNutritionPerson["meals"][number] | undefined;
  foods: readonly MealNutritionFood[];
  showEater: boolean;
}) {
  const eaten = foods.filter(isEatenFood);
  const projected = foods.filter((food) => food.intakeState !== "skipped");
  if (!summary || projected.length === 0) return null;
  const hasPlans = projected.length > eaten.length;
  return (
    <div className="min-w-0">
      {showEater ? (
        <h4 className="text-xs font-medium text-foreground">{eater.name}</h4>
      ) : null}
      {eaten.length > 0 ? (
        <MeasureFigures
          label={eater.name}
          totals={summary.totals}
          foods={eaten}
          rough={summary.hasEstimates}
        />
      ) : null}
      {hasPlans ? (
        <>
          <p className="m-0 mt-1 text-2xs text-muted-foreground">
            {eaten.length > 0 ? "With plans" : "Planned"}
          </p>
          <MeasureFigures
            label={`${eater.name} with plans`}
            totals={summary.projectedTotals}
            foods={projected}
            rough={summary.projectedHasEstimates}
          />
        </>
      ) : null}
    </div>
  );
}

/** One meal of the day: its photos beside who ate what, and what it came to. */
export function DiaryMealEntry({
  meal: entry,
  mealKind,
  images,
  recipes,
  eaters,
  members,
  onAdd,
  actions,
}: {
  meal: MealNutritionFood["meal"];
  mealKind: MealKind | null;
  images: readonly DisplayImageSummary[] | null | undefined;
  /** Dishes on the meal's menu, shown until someone has a portion. */
  recipes: readonly { id: RecipeShortcode; name: string }[];
  /** The people in view, with their day's nutrition when they have any. */
  eaters: readonly { member: DiaryEater; person: MealNutritionPerson | null }[];
  /** Everyone in the household, for logging the same food for someone else. */
  members: readonly DiaryEater[];
  onAdd: () => void;
  actions: DiaryFoodActions;
}) {
  const [entryReview, setEntryReview] = useState<DiaryEntryReviewRequest>();
  const name = mealSlotDisplayName(entry);
  const mealType = fieldValueOf(entry.fields.mealType);
  const showEater = eaters.length > 1;
  const servings = eaters.map(({ member, person }) => ({
    member,
    summary: person?.meals.find((row) => row.meal.id === entry.id),
    foods: (person?.foods ?? []).filter((food) => food.meal.id === entry.id),
  }));
  const dishes = new Map<
    string,
    { food: MealNutritionFood; eater: DiaryEater; showFigures: boolean }[]
  >();
  for (const { member, foods } of servings) {
    const counted = foods.filter((food) => food.intakeState !== "skipped");
    for (const food of foods) {
      const key = dishKey(food);
      const portion = {
        food,
        eater: member,
        // A lone portion is already the total printed above it.
        showFigures: foods.length > 1 || counted.length === 0,
      };
      const portions = dishes.get(key);
      if (portions) portions.push(portion);
      else dishes.set(key, [portion]);
    }
  }
  const pictured = picturesOf(images).length > 0;
  return (
    <article
      aria-label={name}
      className="min-w-0 border-t border-border py-4 first:border-t-0"
    >
      <div className="mb-2 flex items-start justify-between gap-3">
        <Row align="center" gap="xs" wrap className="min-w-0">
          {createElement(mealTypeIcon(mealType), {
            className: "size-4 shrink-0 text-muted-foreground",
          })}
          <h3 className="min-w-0 text-base font-semibold break-words text-foreground-strong">
            <EntityRefLink entity="meal" id={entry.id} name={name} bare />
          </h3>
          {mealType && entry.name ? (
            <span className="text-xs text-muted-foreground">
              {MEAL_TYPE_LABELS[mealType]}
            </span>
          ) : null}
          {mealKind && mealKind !== "cooked" ? (
            <Badge variant="secondary" size="xs">
              {MEAL_KIND_LABELS[mealKind]}
            </Badge>
          ) : null}
        </Row>
        <Button
          type="button"
          size="xs"
          variant="outline"
          className="min-h-11 shrink-0 sm:min-h-0"
          aria-label={`Add food to ${name}`}
          onClick={onAdd}
        >
          <AddIcon className="size-3" />
          Add
        </Button>
      </div>
      <div
        className={cn(
          "grid min-w-0 gap-4",
          pictured && "sm:grid-cols-[12rem_minmax(0,1fr)]",
        )}
      >
        {pictured ? (
          <MealPhotos
            mealId={entry.id}
            mealName={name}
            images={images}
            className="self-start"
          />
        ) : null}
        <div className="min-w-0 space-y-3">
          {dishes.size === 0 ? (
            <div className="space-y-1 text-sm">
              {recipes.map((recipe) => (
                <p
                  key={recipe.id}
                  className="m-0 font-medium text-foreground-strong"
                >
                  <EntityRefLink
                    entity="recipe"
                    id={recipe.id}
                    name={recipe.name}
                    bare
                  />
                </p>
              ))}
              <p className="m-0 text-muted-foreground">
                No portions logged yet.
              </p>
            </div>
          ) : (
            <>
              <div
                className={cn(
                  "grid min-w-0 gap-x-8 gap-y-3",
                  showEater && "xl:grid-cols-2",
                )}
              >
                {servings.map(({ member, summary, foods }) => (
                  <EaterTotals
                    key={member.id}
                    eater={member}
                    summary={summary}
                    foods={foods}
                    showEater={showEater}
                  />
                ))}
              </div>
              <ul className="m-0 list-none divide-y divide-border border-t border-border p-0">
                {[...dishes].map(([key, portions]) => {
                  const dish = portions[0]!.food;
                  return (
                    <li key={key} className="min-w-0 py-2">
                      <div className="flex items-center justify-between gap-2">
                        <span
                          className={cn(
                            "min-w-0 text-sm font-medium break-words text-foreground-strong",
                            portions.every(
                              ({ food }) => food.intakeState === "skipped",
                            ) && "line-through",
                          )}
                        >
                          <MealFoodSource food={dish} />
                        </span>
                        {dish.sourceKind === "recipe" ? (
                          <Button
                            type="button"
                            size="xs"
                            variant="ghost"
                            className="min-h-11 shrink-0 sm:min-h-0"
                            aria-label={`Balance ${dish.name} portions`}
                            onClick={() => actions.onBalance(dish)}
                          >
                            <AdjustIcon className="size-3" />
                            Balance
                          </Button>
                        ) : null}
                      </div>
                      <div className="space-y-1">
                        {portions.map(({ food, eater, showFigures }) => (
                          <Portion
                            key={`${eater.id}:${diaryFoodKey(food)}`}
                            food={food}
                            eater={eater}
                            partner={
                              members.find(({ id }) => id !== eater.id) ?? null
                            }
                            showEater={showEater}
                            showFigures={showFigures}
                            actions={actions}
                            onReview={setEntryReview}
                          />
                        ))}
                      </div>
                    </li>
                  );
                })}
              </ul>
            </>
          )}
        </div>
      </div>
      {entryReview ? (
        <DiaryEntryReview
          request={entryReview}
          onClose={() => setEntryReview(undefined)}
        />
      ) : null}
    </article>
  );
}
