import { fieldValueOf } from "@cubby/schemas/field-envelope";
import type { MealRecipeId, MealShortcode } from "@cubby/schemas/identifiers";
import type {
  MealNutritionFood,
  MealNutritionInput,
  MealNutritionPerson,
} from "@cubby/schemas/meal";
import { MEAL_TYPE_LABELS } from "@cubby/schemas/meal-classification";
import type { NutritionTotals } from "@cubby/schemas/nutrition";
import type { RecipeDecisions } from "@cubby/schemas/recipe-shared";
import { getErrorMessage } from "@cubby/shared";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { toast } from "sonner";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { entityDetailLink } from "~/entity/entities";
import { meal } from "~/integrations/tanstack-query/generated/domains/meal.gen";
import { hasNutritionAffectingDecisions } from "~/lib/recipe-decisions";
import { RecordList, RecordRow } from "~/ui/domain/record-list";
import { DeleteIcon } from "~/ui/icons/delete.gen";
import { EditIcon } from "~/ui/icons/edit.gen";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import { Disclosure } from "~/ui/surfaces/disclosure";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

import { AddFoodDialog } from "./add-food-dialog";
import { FoodAmountReadout } from "./food-amount-editor";
import { MealTotalDisclosure, SpokenMeasure } from "./meal-contributions";
import { hasMissingAlternatives, mealEstimateText } from "./meal-measurement";
import { MealNutritionEstimates } from "./meal-nutrition";

const MACROS = [
  { key: "kcal", label: "Calories", unit: "kcal" },
  { key: "protein", label: "Protein", unit: "g" },
  { key: "carbs", label: "Carbs", unit: "g" },
  { key: "fat", label: "Fat", unit: "g" },
] as const;

function Macros({
  totals,
  prominent = false,
  estimated = false,
  foods,
}: {
  totals: NutritionTotals;
  prominent?: boolean;
  estimated?: boolean;
  foods?: readonly MealNutritionFood[];
}) {
  return (
    <dl className="grid grid-cols-4 gap-2">
      {MACROS.map(({ key, label, unit }) => {
        const text = mealEstimateText(
          totals.nutrition[key],
          key === "kcal" ? "kcal" : "macro",
          unit,
          {
            rough: estimated,
            incompleteAlternatives: foods?.some((food) =>
              hasMissingAlternatives(food.totals.nutrition[key]),
            ),
          },
        );
        return (
          <div key={key} className="min-w-0">
            <dt className="text-xs text-muted-foreground">{label}</dt>
            <dd
              className={`${prominent ? "text-xl font-semibold" : "text-sm"} tabular-nums`}
            >
              <SpokenMeasure {...text} />
            </dd>
          </div>
        );
      })}
    </dl>
  );
}

function isEaten(food: MealNutritionFood) {
  return food.intakeState === "logged" || food.intakeState === "assumed_eaten";
}

function FoodName({ food }: { food: MealNutritionFood }) {
  if (food.sourceKind === "manual") return <span>{food.name}</span>;
  return (
    <Link
      {...(food.sourceKind === "recipe"
        ? entityDetailLink("recipe", food.recipeId)
        : food.sourceKind === "ingredient"
          ? entityDetailLink("ingredient", food.ingredientId)
          : entityDetailLink("product", food.productId))}
      className="hover:underline"
    >
      {food.name}
    </Link>
  );
}

function sourceEstimateDescription(food: MealNutritionFood): string {
  switch (food.sourceKind) {
    case "product":
      return food.isEstimate
        ? "Logged as a rough estimate; totals follow the product’s current nutrition and unit mappings."
        : "This entered amount stays fixed; estimates follow the product’s current nutrition and unit mappings.";
    case "ingredient":
      return food.isEstimate
        ? "Logged as a rough estimate; totals follow the ingredient’s currently linked products."
        : "This entered amount stays fixed; estimates follow the ingredient’s currently linked products.";
    case "recipe":
      return "This entered amount stays fixed; estimates follow the current recipe and preparation yield.";
    case "manual":
      return food.isEstimate
        ? "Nutrition was entered directly as a rough estimate for this serving."
        : "Nutrition was entered directly for this serving.";
  }
}

/** Foods grouped under their meal, meals in first-listed order. */
function mealGroupsOf(foods: readonly MealNutritionFood[]) {
  const groups = new Map<
    string,
    { meal: MealNutritionFood["meal"]; foods: MealNutritionFood[] }
  >();
  for (const food of foods) {
    const group = groups.get(food.meal.id);
    if (group) group.foods.push(food);
    else groups.set(food.meal.id, { meal: food.meal, foods: [food] });
  }
  return [...groups.values()];
}

/** A meal's name and its macros above that meal's foods. */
function MealHeading({
  meal: heading,
  meals,
  foods,
}: {
  meal: MealNutritionFood["meal"];
  foods: readonly MealNutritionFood[];
  meals: MealNutritionPerson["meals"];
}) {
  const mealType = fieldValueOf(heading.fields.mealType);
  return (
    <div className="mb-2 border-b pb-3">
      <h4 className="mb-2 text-sm font-semibold">
        <EntityRefLink
          entity="meal"
          id={heading.id}
          name={
            heading.name ?? (mealType ? MEAL_TYPE_LABELS[mealType] : "Meal")
          }
          bare
        />
      </h4>
      {meals
        .filter((m) => m.meal.id === heading.id)
        .map((m) => (
          <div key={m.meal.id}>
            <Macros
              totals={m.totals}
              estimated={m.hasEstimates}
              foods={foods}
            />
            <MealTotalDisclosure totals={m.totals} foods={foods} />
          </div>
        ))}
    </div>
  );
}

/** A food row's macros, then its estimate evidence and portion commands. */
function FoodDetail({
  person,
  food,
  recipeEditingAvailable,
  onEdit,
  onRemove,
}: {
  person: MealNutritionPerson;
  food: MealNutritionFood;
  recipeEditingAvailable: boolean;
  onEdit?: (person: MealNutritionPerson, food: MealNutritionFood) => void;
  onRemove?: (
    food: Exclude<MealNutritionFood, { sourceKind: "recipe" }>,
  ) => void;
}) {
  return (
    <div className="pb-2">
      <Macros totals={food.totals} estimated={food.isEstimate} />
      <Disclosure
        summary="Details and editing"
        keepFolded
        className="mt-2 text-xs"
      >
        <Stack gap="md">
          <Description size="xs">{sourceEstimateDescription(food)}</Description>
          <MealNutritionEstimates totals={food.totals} />
          <Row gap="sm">
            {food.sourceKind === "recipe" && !recipeEditingAvailable ? (
              <Link
                {...entityDetailLink("meal", food.meal.id)}
                className="py-3 hover:underline"
              >
                Edit portion in meal
              </Link>
            ) : (
              onEdit && (
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => onEdit(person, food)}
                >
                  <EditIcon className="size-3.5" />
                  Edit amount
                </Button>
              )
            )}
            {food.sourceKind !== "recipe" && onRemove && (
              <Button variant="ghost" size="sm" onClick={() => onRemove(food)}>
                <DeleteIcon className="size-3.5" />
                Remove food
              </Button>
            )}
            {food.sourceKind === "recipe" &&
              food.sourceMealId !== food.meal.id && (
                <Link
                  {...entityDetailLink("meal", food.sourceMealId)}
                  className="py-3 hover:underline"
                >
                  Preparation meal
                </Link>
              )}
          </Row>
        </Stack>
      </Disclosure>
    </div>
  );
}

function NutritionPeople({
  people,
  compact = false,
  showMeals = false,
  decisionsByMealRecipeId,
  onEdit,
  onRemove,
  recipeEditingAvailable = false,
}: {
  people: MealNutritionPerson[];
  compact?: boolean;
  recipeEditingAvailable?: boolean;
  showMeals?: boolean;
  decisionsByMealRecipeId?: ReadonlyMap<string, RecipeDecisions>;
  onEdit?: (person: MealNutritionPerson, food: MealNutritionFood) => void;
  onRemove?: (
    food: Exclude<MealNutritionFood, { sourceKind: "recipe" }>,
  ) => void;
}) {
  if (!people.length)
    return (
      <p
        className={
          compact
            ? "py-1 text-xs text-muted-foreground"
            : "py-4 text-sm text-muted-foreground"
        }
      >
        {compact
          ? "No food logged yet. Add a portion to see nutrition."
          : "No portions entered yet. Add food and an amount for each person to see their macros."}
      </p>
    );
  const partial = people.some((p) =>
    MACROS.some(({ key }) => p.totals.nutrition[key].status === "partial"),
  );
  const anyEstimates = people.some((p) => p.hasEstimates);
  return (
    <Stack gap="md">
      <div className={compact ? "grid gap-4" : "grid gap-6 xl:grid-cols-2"}>
        {people.map((person) => (
          <section
            key={person.eater.id}
            aria-label={`${person.eater.name} nutrition`}
            className="min-w-0"
          >
            <h3 className="mb-3 text-base font-semibold">
              <EntityRefLink
                entity="ledgerParty"
                id={person.eater.id}
                name={person.eater.name}
                bare
              />
            </h3>
            <div className="rounded-well border border-hairline-soft bg-well/40 px-3 py-3">
              <Macros
                totals={person.totals}
                prominent={!compact}
                estimated={person.hasEstimates}
                foods={person.foods.filter(isEaten)}
              />
              <MealTotalDisclosure
                totals={person.totals}
                foods={person.foods.filter(isEaten)}
              />
            </div>
            {!compact && (
              <>
                {(showMeals
                  ? mealGroupsOf(person.foods)
                  : [{ meal: null, foods: person.foods }]
                ).map((group) => (
                  <div key={group.meal?.id ?? "all"} className="mt-3">
                    {group.meal && (
                      <MealHeading
                        meal={group.meal}
                        meals={person.meals}
                        foods={group.foods.filter(isEaten)}
                      />
                    )}
                    <RecordList aria-label={`${person.eater.name} foods`}>
                      {group.foods.map((food) => (
                        <RecordRow
                          key={
                            food.sourceKind === "recipe"
                              ? `${food.mealRecipeId}:${food.meal.id}`
                              : food.id
                          }
                          clip={false}
                          primary={
                            <span className="min-w-0 font-medium break-words">
                              <FoodName food={food} />
                              {food.sourceKind === "recipe" &&
                              hasNutritionAffectingDecisions(
                                decisionsByMealRecipeId?.get(food.mealRecipeId),
                              ) ? (
                                <Badge
                                  variant="secondary"
                                  size="xs"
                                  className="ml-1.5 align-middle font-sans tracking-normal normal-case"
                                >
                                  Custom choices
                                </Badge>
                              ) : null}
                              {food.isEstimate ? (
                                <Badge
                                  variant="secondary"
                                  size="xs"
                                  className="ml-1.5 align-middle font-sans tracking-normal normal-case"
                                >
                                  Est.
                                </Badge>
                              ) : null}
                            </span>
                          }
                          trailing={
                            <Row align="center" gap="xs">
                              <FoodAmountReadout
                                amount={food.amount}
                                estimate={food}
                              />
                              {(food.sourceKind !== "recipe" ||
                                recipeEditingAvailable) &&
                              onEdit ? (
                                <Button
                                  type="button"
                                  variant="ghost"
                                  size="icon-sm"
                                  className="size-6 text-muted-foreground hover:text-foreground"
                                  aria-label={`Edit ${food.name} portion for ${person.eater.name}`}
                                  onClick={() => onEdit(person, food)}
                                >
                                  <EditIcon className="size-3.5" />
                                </Button>
                              ) : null}
                            </Row>
                          }
                          detail={
                            <FoodDetail
                              person={person}
                              food={food}
                              recipeEditingAvailable={recipeEditingAvailable}
                              onEdit={onEdit}
                              onRemove={onRemove}
                            />
                          }
                        />
                      ))}
                    </RecordList>
                  </div>
                ))}
                <Disclosure
                  summary={`All nutrients for ${person.eater.name}`}
                  keepFolded
                  className="border-t pt-2 text-xs"
                >
                  <MealNutritionEstimates totals={person.totals} />
                </Disclosure>
              </>
            )}
          </section>
        ))}
      </div>
      {(partial || anyEstimates) && (
        <Description size="xs">
          {[
            partial
              ? "+ means a known subtotal; some food nutrition is missing. — means unavailable."
              : null,
            anyEstimates ? "~ includes a rough estimate." : null,
          ]
            .filter(Boolean)
            .join(" ")}
        </Description>
      )}
    </Stack>
  );
}

export function MealNutritionSummary({
  mealId,
  decisionsByMealRecipeId,
  onEditRecipe,
}: {
  mealId: MealShortcode;
  decisionsByMealRecipeId?: ReadonlyMap<string, RecipeDecisions>;
  onEditRecipe?: (id: MealRecipeId) => void;
}) {
  return (
    <NutritionSummary
      input={{ mealId }}
      decisionsByMealRecipeId={decisionsByMealRecipeId}
      onEditRecipe={onEditRecipe}
    />
  );
}

export function NutritionSummary({
  input,
  compact,
  decisionsByMealRecipeId,
  onEditRecipe,
}: {
  input: MealNutritionInput;
  compact?: boolean;
  decisionsByMealRecipeId?: ReadonlyMap<string, RecipeDecisions>;
  onEditRecipe?: (id: MealRecipeId) => void;
}) {
  const query = useQuery(meal.getNutrition.queryOptions(input));
  const [editing, setEditing] =
    useState<Parameters<typeof AddFoodDialog>[0]["editing"]>();
  const remove = useMutation(
    meal.removeFood.mutationOptions({
      onSuccess: () => toast.success("Food removed"),
    }),
  );
  if (query.error)
    return (
      <Row gap="sm">
        <p role="alert" className="text-sm">
          Couldn’t load nutrition. {getErrorMessage(query.error)}
        </p>
        <Button variant="outline" onClick={() => void query.refetch()}>
          Retry
        </Button>
      </Row>
    );
  if (!query.data)
    return (
      <output className="block py-4 text-sm text-muted-foreground">
        Loading nutrition…
      </output>
    );
  return (
    <>
      <NutritionPeople
        people={query.data.people}
        compact={compact}
        recipeEditingAvailable={onEditRecipe != null}
        showMeals={"date" in input}
        decisionsByMealRecipeId={decisionsByMealRecipeId}
        onEdit={(person, food) => {
          if (food.sourceKind === "recipe") onEditRecipe?.(food.mealRecipeId);
          else setEditing({ food, eaterId: person.eater.id });
        }}
        onRemove={(food) => {
          if (!remove.isPending)
            remove.mutate({ mealId: food.meal.id, id: food.id });
        }}
      />
      {editing && (
        <AddFoodDialog
          mealId={editing.food.meal.id}
          date={editing.food.meal.date}
          open
          onOpenChange={(open) => {
            if (!open) setEditing(undefined);
          }}
          editing={editing}
        />
      )}
    </>
  );
}
