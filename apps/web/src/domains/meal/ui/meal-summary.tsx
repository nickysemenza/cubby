import { fieldValueOf } from "@cubby/schemas/field-envelope";
import type {
  MealShortcode,
  RecipeShortcode,
} from "@cubby/schemas/identifiers";
import type { MealNutritionPerson } from "@cubby/schemas/meal";
import {
  contributesToShoppingList,
  MEAL_TYPE_LABELS,
} from "@cubby/schemas/meal-classification";
import { getErrorMessage } from "@cubby/schemas/values/error-utils";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { cn } from "cn";
import { useMemo, useState } from "react";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { entityDetailFor } from "~/entity/entity-detail";
import type { DetailRecordOf } from "~/entity/entity-detail/detail-record";
import type { EntitySummaryComponent } from "~/entity/entity-detail/summary-contract";
import { meal as mealOperations } from "~/integrations/tanstack-query/generated/domains/meal.gen";
import { formatCount } from "~/lib/number-format";
import {
  computeDualCost,
  useUnitSystemPreference,
} from "~/lib/quantity-presentation";
import { toggleInSet } from "~/lib/toggle-in-set";
import { useHouseholdToday } from "~/lib/use-household-today";
import { DualCostSummaryInline } from "~/ui/data-ink/dual-cost-display";
import { UnitSystemSwitch } from "~/ui/data-ink/quantity-display";
import {
  FullRecordBridgeFooter,
  SummarySection,
} from "~/ui/domain/summary-blocks";
import { Picker } from "~/ui/forms/picker";
import type { PickerOption } from "~/ui/forms/picker-option";
import { AddIcon } from "~/ui/icons/add.gen";
import { ContactSheetIcon } from "~/ui/icons/contact-sheet.gen";
import { DecrementIcon } from "~/ui/icons/decrement.gen";
import { MealIcon } from "~/ui/icons/meal.gen";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import { showErrorToast } from "~/ui/primitives/error-details";
import { LoadingLine } from "~/ui/primitives/loading-line";
import { Row } from "~/ui/surfaces/row";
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
import { hasMealPhotos, MealPhotos, picturesOf } from "./meal-photos";
import { MealPreparationOverlays } from "./meal-preparation/preparation-overlays";
import { PreparedDishes } from "./meal-preparation/prepared-dishes";
import { RecipeFoodDialog } from "./meal-preparation/recipe-food-dialog";
import { useMealPreparationController } from "./meal-preparation/use-meal-preparation-controller";
import { mealAllocationStart } from "./meal-search";
import { ShoppingMatrix } from "./shopping-matrix";
import {
  buildShoppingColumns,
  buildShoppingRows,
  mealShoppingItems,
  partitionShoppingRows,
  shoppingCostInputs,
} from "./shopping-model";
import { useInvalidateMeals } from "./use-meal-mutations";

type MealDetail = DetailRecordOf<"meal">;
type MealSummaryMode = "meal" | "shopping";

const MODE_OPTIONS: readonly (PickerOption & { value: MealSummaryMode })[] = [
  { value: "meal", label: "Meal", icon: <MealIcon className="size-4" /> },
  {
    value: "shopping",
    label: "Shopping",
    icon: <ContactSheetIcon className="size-4" />,
  },
];

const SCALE_STEP = 0.5;

const scaleLabel = (scale: number): string => `×${formatCount(scale, 2)}`;

// ── Shopping mode ─────────────────────────────────────────────────────────────

function useUpdateMealRecipe(mealId: MealShortcode) {
  const queryClient = useQueryClient();
  const invalidate = useInvalidateMeals();
  const mealKey = entityDetailFor("meal").queryKey(mealId);
  return useMutation({
    ...mealOperations.updateRecipe.mutationOptions(),
    onSuccess: (updated) => {
      queryClient.setQueryData(mealKey, updated);
    },
    onError: (error) => showErrorToast(error),
    onSettled: invalidate,
  });
}

function RecipeScaleSteppers({ meal }: { meal: MealDetail }) {
  const update = useUpdateMealRecipe(meal.id);
  if (meal.recipes.length === 0) return null;
  return (
    <ul className="m-0 flex list-none flex-col p-0">
      {meal.recipes.map((mealRecipe) => (
        <li
          key={mealRecipe.id}
          className="flex min-w-0 items-center justify-between gap-3 border-b border-border py-1.5"
        >
          <EntityRefLink
            entity="recipe"
            id={mealRecipe.recipe.id}
            name={mealRecipe.recipe.name}
            className="min-w-0"
          />
          <Row align="center" gap="xs">
            <Button
              type="button"
              variant="outline"
              size="icon-sm"
              aria-label={`Scale ${mealRecipe.recipe.name} down`}
              disabled={update.isPending || mealRecipe.scale <= SCALE_STEP}
              onClick={() =>
                update.mutate({
                  id: mealRecipe.id,
                  scale: Math.max(SCALE_STEP, mealRecipe.scale - SCALE_STEP),
                })
              }
            >
              <DecrementIcon />
            </Button>
            <span className="min-w-12 text-center font-mono text-sm tabular-nums">
              {scaleLabel(mealRecipe.scale)}
            </span>
            <Button
              type="button"
              variant="outline"
              size="icon-sm"
              aria-label={`Scale ${mealRecipe.recipe.name} up`}
              disabled={update.isPending}
              onClick={() =>
                update.mutate({
                  id: mealRecipe.id,
                  scale: mealRecipe.scale + SCALE_STEP,
                })
              }
            >
              <AddIcon />
            </Button>
          </Row>
        </li>
      ))}
    </ul>
  );
}

function MealMatrixMode({ meal }: { meal: MealDetail }) {
  const mealId = meal.id;
  const [unitPreference, setUnitPreference] = useUnitSystemPreference();
  // Local Have toggles: a checked row is on hand, so it leaves the checkout.
  const [have, setHave] = useState<ReadonlySet<string>>(new Set());
  const shoppingQuery = useQuery(
    mealOperations.getShoppingList.queryOptions({
      from: mealAllocationStart(meal.date),
      to: meal.date,
      excludedMealIds: [],
    }),
  );

  const excludedSiblingMeals = useMemo(() => {
    const excluded = new Set<string>();
    for (const m of shoppingQuery.data?.meals ?? []) {
      if (m.id !== mealId) excluded.add(m.id);
    }
    return excluded;
  }, [shoppingQuery.data?.meals, mealId]);

  const matrixModel = useMemo(() => {
    if (!shoppingQuery.data) return null;
    const mealItems = mealShoppingItems(shoppingQuery.data.items, mealId);
    if (mealItems.length === 0) return null;
    const allRows = buildShoppingRows(mealItems, have);
    const { buyRows, coveredRows } = partitionShoppingRows(allRows);
    const { columns, groups } = buildShoppingColumns(
      { meals: shoppingQuery.data.meals, items: mealItems },
      excludedSiblingMeals,
    );
    const unexpanded = shoppingQuery.data.unexpanded.filter(
      (u) => u.mealId === mealId,
    );
    return {
      rows: [...buyRows, ...coveredRows],
      buyRows,
      columns,
      groups,
      unexpanded,
    };
  }, [shoppingQuery.data, mealId, excludedSiblingMeals, have]);

  const checkout = useMemo(() => {
    if (!matrixModel) return null;
    const toBuy = matrixModel.buyRows.filter((row) => !row.isChecked);
    return {
      toBuy: toBuy.length,
      onHand: matrixModel.buyRows.length - toBuy.length,
      summary: computeDualCost(shoppingCostInputs(toBuy)),
    };
  }, [matrixModel]);

  return (
    <Stack gap="md">
      <section aria-label="Recipes and scale" className="min-w-0">
        <h3 className="mb-1 text-sm font-semibold text-foreground-strong">
          Recipes
        </h3>
        <RecipeScaleSteppers meal={meal} />
      </section>
      <Row
        align="center"
        justify="between"
        gap="sm"
        wrap
        className="border-y border-border py-2"
      >
        <Row align="baseline" gap="sm" wrap className="text-xs">
          {checkout && checkout.summary.pricedCount > 0 ? (
            <DualCostSummaryInline summary={checkout.summary} />
          ) : (
            <span className="text-muted-foreground">No priced items yet</span>
          )}
          {checkout ? (
            <span className="font-mono text-muted-foreground tabular-nums">
              {formatCount(checkout.toBuy)} to buy ·{" "}
              {formatCount(checkout.onHand)} have
            </span>
          ) : null}
        </Row>
        <Row align="center" gap="sm">
          {have.size > 0 ? (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              onClick={() => setHave(new Set())}
            >
              Reset have
            </Button>
          ) : null}
          <UnitSystemSwitch
            value={unitPreference}
            onValueChange={setUnitPreference}
          />
        </Row>
      </Row>
      {shoppingQuery.isPending ? (
        <LoadingLine align="center" label="Loading shopping matrix…" />
      ) : matrixModel && matrixModel.columns.length > 0 ? (
        <>
          <ShoppingMatrix
            rows={matrixModel.rows}
            columns={matrixModel.columns}
            groups={matrixModel.groups}
            unexpanded={matrixModel.unexpanded}
            excluded={excludedSiblingMeals}
            preference={unitPreference}
            onToggleCheck={(key) => setHave((prev) => toggleInSet(prev, key))}
          />
          <Description size="xs">
            Tick an ingredient you already have to drop it from the checkout
            total. Have toggles stay on this page.
          </Description>
        </>
      ) : (
        <Description size="xs">Nothing to buy for this meal.</Description>
      )}
    </Stack>
  );
}

// ── Meal mode ───────────────────────────────────────────────────────────────

/** Each person's share of the meal: totals that open their sources, then their portions. */
function EaterPortions({ person }: { person: MealNutritionPerson }) {
  const eaten = person.foods.filter(isEatenFood);
  const projected = person.foods.filter(
    (food) => food.intakeState !== "skipped",
  );
  const hasPlans = projected.length > eaten.length;
  return (
    <section
      aria-label={`${person.eater.name} at this meal`}
      className="min-w-0 space-y-2"
    >
      <h4 className="text-base font-semibold text-foreground-strong">
        <EntityRefLink
          entity="ledgerParty"
          id={person.eater.id}
          name={person.eater.name}
          bare
        />
      </h4>
      {eaten.length > 0 ? (
        <MeasureFigures
          label={person.eater.name}
          totals={person.totals}
          foods={eaten}
          rough={person.hasEstimates}
        />
      ) : null}
      {hasPlans ? (
        <div>
          <p className="m-0 text-2xs text-muted-foreground">
            {eaten.length > 0 ? "With plans" : "Planned"}
          </p>
          <MeasureFigures
            label={`${person.eater.name} with plans`}
            totals={person.projectedTotals}
            foods={projected}
            rough={person.projectedHasEstimates}
          />
        </div>
      ) : null}
      <ul className="m-0 list-none divide-y divide-border border-t border-border p-0">
        {person.foods.map((food) => {
          const status = resolveFoodStatus(food);
          return (
            <li key={diaryFoodKey(food)} className="min-w-0 py-2">
              <p className="m-0 flex flex-wrap items-baseline gap-x-2 text-sm font-medium break-words text-foreground-strong">
                <MealFoodSource food={food} />
                {status !== "logged" ? (
                  <Badge variant="secondary" size="xs">
                    {DIARY_STATUS_LABELS[status]}
                  </Badge>
                ) : null}
              </p>
              <FoodAmountReadout amount={food.amount} estimate={food} />
              {person.foods.length > 1 ? (
                <p className="m-0 font-mono text-2xs text-muted-foreground tabular-nums">
                  <MealMacroInline
                    nutrition={food.totals.nutrition}
                    cost={food.totals.cost}
                    rough={food.isEstimate}
                  />
                </p>
              ) : null}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

function MealTable({ mealId }: { mealId: MealShortcode }) {
  const query = useQuery(mealOperations.getNutrition.queryOptions({ mealId }));
  if (query.error)
    return (
      <Row gap="sm" align="center" wrap>
        <p role="alert" className="m-0 text-sm text-destructive">
          Couldn’t load portions. {getErrorMessage(query.error)}
        </p>
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => void query.refetch()}
        >
          Retry
        </Button>
      </Row>
    );
  if (!query.data) return <LoadingLine label="Loading portions…" />;
  if (query.data.people.length === 0)
    return (
      <Description size="xs">
        No portions logged yet. Add food to record who ate what.
      </Description>
    );
  return (
    <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,20rem),1fr))] gap-x-8 gap-y-6">
      {query.data.people.map((person) => (
        <EaterPortions key={person.eater.id} person={person} />
      ))}
    </div>
  );
}

function MealDishes({
  meal,
  preparation,
}: {
  meal: MealDetail;
  preparation: ReturnType<typeof useMealPreparationController>;
}) {
  if (preparation.view) {
    return preparation.view.preparations.length > 0 ? (
      <PreparedDishes
        preparations={preparation.view.preparations}
        onOpenPortions={preparation.openCurrentPreparation}
      />
    ) : (
      <Description size="xs">No recipes or leftovers on this meal.</Description>
    );
  }
  if (!preparation.loadError) return <LoadingLine label="Loading dishes…" />;
  return (
    <div className="space-y-1 text-sm">
      {meal.recipes.map(({ id, recipe }) => (
        <p key={id} className="m-0">
          <EntityRefLink
            entity="recipe"
            id={recipe.id}
            name={recipe.name}
            bare
          />
        </p>
      ))}
      <Row gap="sm" align="center" wrap>
        <p role="alert" className="m-0 text-destructive">
          Couldn’t load batches and yields.{" "}
          {getErrorMessage(preparation.loadError)}
        </p>
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => void preparation.refetchPreparations()}
        >
          Retry
        </Button>
      </Row>
    </div>
  );
}

/**
 * The meal's curated Summary lens: its photos beside the dishes and batches,
 * then who ate what. A meal still to be cooked opens on Shopping instead, the
 * scale steppers and a local Have/Buy matrix that recalculates the checkout;
 * one that buys nothing, such as leftovers, has no Shopping view to offer.
 */
export const MealSummary: EntitySummaryComponent<"meal"> = ({
  record: meal,
  onOpenFullRecord,
  fullRecordLinks,
}) => {
  const today = useHouseholdToday();
  const images = fieldValueOf(meal.fields.displayImages);
  const canShop =
    meal.recipes.length > 0 &&
    contributesToShoppingList(fieldValueOf(meal.fields.mealKind) ?? "cooked");
  const toCook = today != null && meal.date >= today && !hasMealPhotos(images);
  const [chosenMode, setChosenMode] = useState<MealSummaryMode | null>(null);
  const mode: MealSummaryMode = canShop
    ? (chosenMode ?? (toCook ? "shopping" : "meal"))
    : "meal";
  const invalidate = useInvalidateMeals();
  const preparation = useMealPreparationController({
    mealId: meal.id,
    mealDate: meal.date,
    invalidate,
  });
  const [addFoodOpen, setAddFoodOpen] = useState(false);
  const [recipeFoodId, setRecipeFoodId] = useState<RecipeShortcode | null>(
    null,
  );
  const mealType = fieldValueOf(meal.fields.mealType);
  const name = meal.name ?? (mealType ? MEAL_TYPE_LABELS[mealType] : "Meal");
  const pictured = picturesOf(images).length > 0;

  return (
    <Stack gap="lg" className="min-w-0">
      <Row
        align="center"
        justify="between"
        gap="sm"
        wrap
        className="print:hidden"
      >
        {canShop ? (
          <Picker
            mode="segmented"
            label="Meal summary view"
            options={MODE_OPTIONS}
            value={mode}
            onValueChange={(next) => {
              if (next === "shopping" || next === "meal") setChosenMode(next);
            }}
          />
        ) : null}
        <Row align="center" gap="sm">
          <Button type="button" size="sm" onClick={() => setAddFoodOpen(true)}>
            <AddIcon />
            Add food
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={preparation.beginAddPreparedPortion}
          >
            <AddIcon />
            Add leftovers
          </Button>
        </Row>
      </Row>
      {mode === "shopping" ? (
        <MealMatrixMode meal={meal} />
      ) : (
        <>
          <div
            className={cn(
              "grid min-w-0 gap-6",
              pictured && "md:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]",
            )}
          >
            {pictured ? (
              <MealPhotos
                mealId={meal.id}
                mealName={name}
                images={images}
                className="self-start"
              />
            ) : null}
            <section aria-label="Dishes" className="min-w-0">
              <h3 className="mb-1 text-sm font-semibold text-foreground-strong">
                Dishes
              </h3>
              <MealDishes meal={meal} preparation={preparation} />
            </section>
          </div>
          <SummarySection title="Who ate what">
            <MealTable mealId={meal.id} />
          </SummarySection>
        </>
      )}
      <FullRecordBridgeFooter
        items={fullRecordLinks}
        onOpenFullRecord={onOpenFullRecord}
      />
      <AddFoodDialog
        mealId={meal.id}
        date={meal.date}
        mealKind={fieldValueOf(meal.fields.mealKind) ?? undefined}
        open={addFoodOpen}
        onOpenChange={setAddFoodOpen}
        onRecipe={(recipeId) => {
          setAddFoodOpen(false);
          setRecipeFoodId(recipeId);
        }}
      />
      <RecipeFoodDialog
        mealId={meal.id}
        date={meal.date}
        recipeId={recipeFoodId}
        onClose={() => setRecipeFoodId(null)}
      />
      <MealPreparationOverlays
        preparation={preparation}
        currentMealId={meal.id}
      />
    </Stack>
  );
};
