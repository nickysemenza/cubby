import type { MealRecipeId, MealShortcode } from "@cubby/schemas/identifiers";
import type {
  MealNutritionFood,
  MealNutritionInput,
  MealNutritionPerson,
} from "@cubby/schemas/meal";
import type { RecipeDecisions } from "@cubby/schemas/recipe-shared";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { type ReactNode, useState } from "react";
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
import { EmptyState } from "~/ui/primitives/empty-state";
import { InlineLoadFailure } from "~/ui/primitives/error-display";
import { LoadingLine } from "~/ui/primitives/loading-line";
import { Disclosure } from "~/ui/surfaces/disclosure";
import { Stack } from "~/ui/surfaces/stack";

import { AddFoodDialog } from "./add-food-dialog";
import {
  DIARY_STATUS_LABELS,
  diaryFoodKey,
  resolveFoodStatus,
} from "./diary-model";
import { FoodAmountReadout } from "./food-amount-editor";
import {
  isEatenFood,
  MealFoodSource,
  MealMacroInline,
  MeasureFigures,
} from "./meal-contributions";
import { MealNutritionEstimates } from "./meal-nutrition";

const MACROS = ["kcal", "protein", "carbs", "fat"] as const;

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

/** How a food's figures are worked out, every nutrient, and its commands. */
function FoodDetail({
  food,
  onRemove,
}: {
  food: MealNutritionFood;
  onRemove: (
    food: Exclude<MealNutritionFood, { sourceKind: "recipe" }>,
  ) => void;
}) {
  return (
    <Disclosure summary="Nutrition details" keepFolded className="text-xs">
      <Stack gap="md">
        <Description size="xs">{sourceEstimateDescription(food)}</Description>
        <MealNutritionEstimates totals={food.totals} />
        {food.sourceKind !== "recipe" ? (
          <Button
            variant="ghost"
            size="sm"
            className="self-start"
            onClick={() => onRemove(food)}
          >
            <DeleteIcon className="size-3.5" />
            Remove food
          </Button>
        ) : food.sourceMealId !== food.meal.id ? (
          <Link
            {...entityDetailLink("meal", food.sourceMealId)}
            className="text-link hover:underline"
          >
            Preparation meal
          </Link>
        ) : null}
      </Stack>
    </Disclosure>
  );
}

function FoodBadge({ children }: { children: ReactNode }) {
  return (
    <Badge
      variant="secondary"
      size="xs"
      className="ml-1.5 align-middle font-sans tracking-normal normal-case"
    >
      {children}
    </Badge>
  );
}

/** One person's share: totals that open their sources, then each portion. */
function PersonPortions({
  person,
  decisionsByMealRecipeId,
  onEdit,
  onRemove,
}: {
  person: MealNutritionPerson;
  decisionsByMealRecipeId: ReadonlyMap<string, RecipeDecisions>;
  onEdit: (person: MealNutritionPerson, food: MealNutritionFood) => void;
  onRemove: (
    food: Exclude<MealNutritionFood, { sourceKind: "recipe" }>,
  ) => void;
}) {
  const { name } = person.eater;
  const eaten = person.foods.filter(isEatenFood);
  const projected = person.foods.filter(
    (food) => food.intakeState !== "skipped",
  );
  return (
    <section aria-label={`${name} at this meal`} className="min-w-0">
      <h3 className="mb-2 text-sm font-semibold">
        <EntityRefLink
          entity="ledgerParty"
          id={person.eater.id}
          name={name}
          bare
        />
      </h3>
      {eaten.length > 0 ? (
        <MeasureFigures
          label={name}
          totals={person.totals}
          foods={eaten}
          rough={person.hasEstimates}
        />
      ) : null}
      {projected.length > eaten.length ? (
        <div className={eaten.length > 0 ? "mt-2" : undefined}>
          <p className="m-0 text-2xs text-muted-foreground">
            {eaten.length > 0 ? "With plans" : "Planned"}
          </p>
          <MeasureFigures
            label={`${name} with plans`}
            totals={person.projectedTotals}
            foods={projected}
            rough={person.projectedHasEstimates}
          />
        </div>
      ) : null}
      <RecordList aria-label={`${name} foods`} className="mt-2">
        {person.foods.map((food) => {
          const status = resolveFoodStatus(food);
          return (
            <RecordRow
              key={diaryFoodKey(food)}
              clip={false}
              primary={
                <span className="min-w-0 font-medium break-words">
                  <MealFoodSource food={food} />
                  {food.sourceKind === "recipe" &&
                  hasNutritionAffectingDecisions(
                    decisionsByMealRecipeId.get(food.mealRecipeId),
                  ) ? (
                    <FoodBadge>Custom choices</FoodBadge>
                  ) : null}
                  {status === "logged" ? null : (
                    <FoodBadge>{DIARY_STATUS_LABELS[status]}</FoodBadge>
                  )}
                </span>
              }
              secondary={
                <>
                  <FoodAmountReadout amount={food.amount} estimate={food} />
                  {/* A single food's figures are the person's totals above. */}
                  {person.foods.length > 1 ? (
                    <span className="block text-2xs text-muted-foreground tabular-nums">
                      <MealMacroInline
                        nutrition={food.totals.nutrition}
                        cost={food.totals.cost}
                        rough={food.isEstimate}
                      />
                    </span>
                  ) : null}
                </>
              }
              trailing={
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  className="size-11 text-muted-foreground hover:text-foreground sm:size-6"
                  aria-label={`Edit ${food.name} portion for ${name}`}
                  onClick={() => onEdit(person, food)}
                >
                  <EditIcon className="size-3.5" />
                </Button>
              }
              detail={<FoodDetail food={food} onRemove={onRemove} />}
            />
          );
        })}
      </RecordList>
      {person.foods.length > 1 ? (
        <Disclosure
          summary={`All nutrients for ${name}`}
          keepFolded
          className="border-t pt-2 text-xs"
        >
          <MealNutritionEstimates totals={person.totals} />
        </Disclosure>
      ) : null}
    </section>
  );
}

const isPartial = (people: readonly MealNutritionPerson[]) =>
  people.some((person) =>
    MACROS.some((key) => person.totals.nutrition[key].status === "partial"),
  );

const PARTIAL_NOTE = (
  <Description size="xs">
    + marks a known subtotal; some food in it has no nutrition data.
  </Description>
);

function useNutrition(input: MealNutritionInput) {
  const query = useQuery(meal.getNutrition.queryOptions(input));
  return {
    people: query.data?.people,
    pending: query.error ? (
      <InlineLoadFailure
        title="nutrition"
        error={query.error}
        onRetry={() => void query.refetch()}
      />
    ) : (
      <LoadingLine label="Loading nutrition…" />
    ),
  };
}

/** Who ate what at one meal, with each portion's amount, figures and edits. */
export function MealPortions({
  mealId,
  decisionsByMealRecipeId,
  onEditRecipe,
}: {
  mealId: MealShortcode;
  decisionsByMealRecipeId: ReadonlyMap<string, RecipeDecisions>;
  onEditRecipe: (id: MealRecipeId) => void;
}) {
  const { people, pending } = useNutrition({ mealId });
  const [editing, setEditing] =
    useState<Parameters<typeof AddFoodDialog>[0]["editing"]>();
  const remove = useMutation(
    meal.removeFood.mutationOptions({
      onSuccess: () => toast.success("Food removed"),
    }),
  );
  if (people === undefined) return pending;
  if (people.length === 0)
    return (
      <EmptyState size="inline">
        No portions yet. Add food to record who ate what.
      </EmptyState>
    );
  return (
    <Stack gap="md">
      <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,24rem),1fr))] gap-6">
        {people.map((person) => (
          <PersonPortions
            key={person.eater.id}
            person={person}
            decisionsByMealRecipeId={decisionsByMealRecipeId}
            onEdit={({ eater }, food) => {
              if (food.sourceKind === "recipe") onEditRecipe(food.mealRecipeId);
              else setEditing({ food, eaterId: eater.id });
            }}
            onRemove={(food) => {
              if (!remove.isPending)
                remove.mutate({ mealId: food.meal.id, id: food.id });
            }}
          />
        ))}
      </div>
      {isPartial(people) ? PARTIAL_NOTE : null}
      {editing ? (
        <AddFoodDialog
          mealId={editing.food.meal.id}
          date={editing.food.meal.date}
          open
          onOpenChange={(open) => {
            if (!open) setEditing(undefined);
          }}
          editing={editing}
        />
      ) : null}
    </Stack>
  );
}

/** Each person's totals for a day, for Today. */
export function DayNutrition({ date }: { date: string }) {
  const { people, pending } = useNutrition({ date });
  if (people === undefined) return pending;
  if (people.length === 0)
    return (
      <EmptyState size="inline">
        No food logged yet. Add a portion to see nutrition.
      </EmptyState>
    );
  return (
    <Stack gap="md">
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
          <MeasureFigures
            label={person.eater.name}
            totals={person.totals}
            rough={person.hasEstimates}
            foods={person.foods.filter(isEatenFood)}
          />
        </section>
      ))}
      {isPartial(people) ? PARTIAL_NOTE : null}
    </Stack>
  );
}
