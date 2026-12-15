import { fieldValueOf } from "@cubby/schemas/field-envelope";
import type {
  MealRecipeId,
  MealShortcode,
  RecipeShortcode,
} from "@cubby/schemas/identifiers";
import type { MealNutritionPerson } from "@cubby/schemas/meal";
import {
  contributesToShoppingList,
  MEAL_TYPE_LABELS,
} from "@cubby/schemas/meal-classification";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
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
import { DateDisplay } from "~/ui/data-ink/date-display";
import { DualCostSummaryInline } from "~/ui/data-ink/dual-cost-display";
import { UnitSystemSwitch } from "~/ui/data-ink/quantity-display";
import { FullRecordBridgeFooter } from "~/ui/domain/summary-blocks";
import { Picker } from "~/ui/forms/picker";
import type { PickerOption } from "~/ui/forms/picker-option";
import { AddIcon } from "~/ui/icons/add.gen";
import { ContactSheetIcon } from "~/ui/icons/contact-sheet.gen";
import { DecrementIcon } from "~/ui/icons/decrement.gen";
import { MealIcon } from "~/ui/icons/meal.gen";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import { showErrorToast } from "~/ui/primitives/error-details";
import { LoadingLine } from "~/ui/primitives/loading-line";
import { Overlay } from "~/ui/surfaces/overlay";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

import { AddFoodDialog } from "./add-food-dialog";
import { MealMacroInline, MealTotalDisclosure } from "./meal-contributions";
import {
  hasMissingAlternatives,
  supportedNutritionPoint,
} from "./meal-measurement";
import { PreparationDecisionImpact } from "./meal-preparation/decision-impact";
import { PortionSheet } from "./meal-preparation/portion-sheet";
import { RecipeFoodDialog } from "./meal-preparation/recipe-food-dialog";
import { useMealPreparationController } from "./meal-preparation/use-meal-preparation-controller";
import { ShoppingMatrix } from "./shopping-matrix";
import {
  buildShoppingColumns,
  buildShoppingRows,
  partitionShoppingRows,
} from "./shopping-model";
import { useInvalidateMeals } from "./use-meal-mutations";

type MealDetail = DetailRecordOf<"meal">;
type MealSummaryMode = "matrix" | "menu";

const MODE_OPTIONS: readonly (PickerOption & { value: MealSummaryMode })[] = [
  {
    value: "matrix",
    label: "Matrix",
    icon: <ContactSheetIcon className="size-4" />,
  },
  { value: "menu", label: "Menu", icon: <MealIcon className="size-4" /> },
];

const SCALE_STEP = 0.5;

const scaleLabel = (scale: number): string => `×${formatCount(scale, 2)}`;

// ── Per-diner nutrition ─────────────────────────────────────────────────────

function useMealNutrition(mealId: MealShortcode) {
  return useQuery(mealOperations.getNutrition.queryOptions({ mealId }));
}

/** A diner's protein / carbs / fat as a 2px energy-split bar. */
function MacroSplitBar({ person }: { person: MealNutritionPerson }) {
  const n = person.totals.nutrition;
  const p = supportedNutritionPoint(n.protein);
  const c = supportedNutritionPoint(n.carbs);
  const f = supportedNutritionPoint(n.fat);
  if (p == null || c == null || f == null || person.hasEstimates) return null;
  if (
    eatenFoods(person).some((food) =>
      (["protein", "carbs", "fat"] as const).some((key) =>
        hasMissingAlternatives(food.totals.nutrition[key]),
      ),
    )
  )
    return null;
  const protein = p * 4;
  const carbs = c * 4;
  const fat = f * 9;
  const total = protein + carbs + fat;
  if (total <= 0) return null;
  const segments = [
    { key: "protein", value: protein, className: "bg-chart-1" },
    { key: "carbs", value: carbs, className: "bg-chart-3" },
    { key: "fat", value: fat, className: "bg-chart-5" },
  ];
  return (
    <span aria-hidden className="flex h-1 w-full overflow-hidden bg-well">
      {segments.map((segment) => (
        <span
          key={segment.key}
          className={segment.className}
          style={{ width: `${(segment.value / total) * 100}%` }}
        />
      ))}
    </span>
  );
}

function eatenFoods(person: MealNutritionPerson) {
  return person.foods.filter(
    (food) =>
      food.intakeState === "logged" || food.intakeState === "assumed_eaten",
  );
}

function DinerMacroRow({ person }: { person: MealNutritionPerson }) {
  const foods = eatenFoods(person);
  return (
    <div className="grid min-w-0 grid-cols-[minmax(0,8rem)_minmax(0,1fr)] items-start gap-x-3 border-b border-border py-1 text-xs">
      <span className="truncate font-medium text-foreground">
        {person.eater.name}
      </span>
      <div className="flex min-w-0 flex-col gap-1">
        <MacroSplitBar person={person} />
        <span className="font-mono text-2xs text-muted-foreground tabular-nums">
          <MealMacroInline
            nutrition={person.totals.nutrition}
            foods={foods}
            rough={person.hasEstimates}
          />
        </span>
        <MealTotalDisclosure totals={person.totals} foods={foods} />
      </div>
    </div>
  );
}

function DinerMacroBar({ mealId }: { mealId: MealShortcode }) {
  const query = useMealNutrition(mealId);
  const people = query.data?.people ?? [];
  if (query.isPending) return <LoadingLine label="Loading portions…" />;
  if (people.length === 0) return null;
  return (
    <section aria-label="Per-diner nutrition" className="min-w-0">
      <h3 className="mb-1 text-2xs tracking-wide text-muted-foreground uppercase">
        Per diner
      </h3>
      {people.map((person) => (
        <DinerMacroRow key={person.eater.id} person={person} />
      ))}
    </section>
  );
}

// ── Matrix mode ─────────────────────────────────────────────────────────────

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
  const mealKind = fieldValueOf(meal.fields.mealKind) ?? "cooked";
  const [unitPreference, setUnitPreference] = useUnitSystemPreference();
  // Local Have toggles: a checked row is on hand, so it leaves the checkout.
  const [have, setHave] = useState<ReadonlySet<string>>(new Set());
  const canShop =
    meal.recipes.length > 0 && contributesToShoppingList(mealKind);
  const shoppingQuery = useQuery({
    ...mealOperations.getShoppingList.queryOptions({
      from: meal.date,
      to: meal.date,
      excludedMealIds: [],
    }),
    enabled: canShop,
  });

  const excludedSiblingMeals = useMemo(() => {
    const excluded = new Set<string>();
    for (const m of shoppingQuery.data?.meals ?? []) {
      if (m.id !== mealId) excluded.add(m.id);
    }
    return excluded;
  }, [shoppingQuery.data?.meals, mealId]);

  const matrixModel = useMemo(() => {
    if (!shoppingQuery.data) return null;
    const mealItems = shoppingQuery.data.items.filter((item) =>
      item.perMeal.some((c) => c.mealId === mealId),
    );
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
      summary: computeDualCost(
        toBuy.map((row) => ({
          estimatedCost: row.item.estimatedCost,
          checkoutCost: row.item.checkoutCost,
          shortfall: row.shortfall,
          presentation: row.item.presentation,
        })),
      ),
    };
  }, [matrixModel]);

  return (
    <Stack gap="md">
      <div className="grid min-w-0 gap-6 md:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
        <section aria-label="Recipes and scale" className="min-w-0">
          <h3 className="mb-1 text-2xs tracking-wide text-muted-foreground uppercase">
            Recipes
          </h3>
          {meal.recipes.length > 0 ? (
            <RecipeScaleSteppers meal={meal} />
          ) : (
            <Description size="xs">No recipes planned yet.</Description>
          )}
        </section>
        <DinerMacroBar mealId={mealId} />
      </div>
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
      {!canShop ? (
        <Description size="xs">
          This meal doesn't add anything to the shopping list.
        </Description>
      ) : shoppingQuery.isPending ? (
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

// ── Menu mode ───────────────────────────────────────────────────────────────

function DinerPortionCards({ mealId }: { mealId: MealShortcode }) {
  const query = useMealNutrition(mealId);
  const people = query.data?.people ?? [];
  if (query.isPending) return <LoadingLine label="Loading portions…" />;
  if (people.length === 0) {
    return (
      <Description size="xs">
        No portions logged yet — add food to record who ate what.
      </Description>
    );
  }
  return (
    <div className="grid gap-x-6 gap-y-3 sm:grid-cols-2">
      {people.map((person) => {
        const foods = eatenFoods(person);
        return (
          <div
            key={person.eater.id}
            className="flex min-w-0 flex-col gap-1 border-t border-hairline-strong pt-2"
          >
            <Row align="baseline" justify="between" gap="sm">
              <span className="font-editorial text-base text-foreground">
                {person.eater.name}
              </span>
            </Row>
            <MacroSplitBar person={person} />
            <span className="font-mono text-2xs text-muted-foreground tabular-nums">
              <MealMacroInline
                nutrition={person.totals.nutrition}
                foods={foods}
                rough={person.hasEstimates}
              />
            </span>
            <MealTotalDisclosure totals={person.totals} foods={foods} />
            {person.foods.length > 0 ? (
              <span className="text-xs text-muted-foreground">
                {person.foods.map((food) => food.name).join(" · ")}
              </span>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}

function MealMenuMode({
  meal,
  onAddFood,
  onAddLeftovers,
  leftovers,
}: {
  meal: MealDetail;
  onAddFood: () => void;
  onAddLeftovers: () => void;
  leftovers: readonly {
    mealRecipeId: MealRecipeId;
    recipe: { id: RecipeShortcode; name: string };
    sourceMeal: { id: MealShortcode; date: string; name: string | null };
  }[];
}) {
  const mealType = fieldValueOf(meal.fields.mealType);
  const title = meal.name ?? (mealType ? MEAL_TYPE_LABELS[mealType] : "Meal");
  return (
    <article className="mx-auto flex w-full max-w-3xl min-w-0 flex-col gap-6 rounded-sheet border border-border bg-sheet px-5 py-6 sm:px-8">
      <header className="flex flex-col items-center gap-1 text-center">
        <span className="text-2xs tracking-wide text-muted-foreground uppercase">
          <DateDisplay start={meal.date} />
        </span>
        <h2 className="font-editorial text-3xl leading-tight tracking-tight text-foreground">
          {title}
        </h2>
        {mealType && meal.name ? (
          <span className="font-editorial text-sm text-muted-foreground italic">
            {MEAL_TYPE_LABELS[mealType]}
          </span>
        ) : null}
      </header>
      <section aria-label="Menu" className="flex flex-col gap-3">
        {meal.recipes.length === 0 && leftovers.length === 0 ? (
          <Description className="text-center">
            Nothing on the menu yet.
          </Description>
        ) : null}
        <ol className="m-0 flex list-none flex-col gap-3 p-0">
          {meal.recipes.map((mealRecipe, index) => (
            <li
              key={mealRecipe.id}
              className="flex items-baseline justify-center gap-3 text-center"
            >
              <span
                aria-hidden
                className="font-editorial text-sm text-muted-foreground italic"
              >
                {index + 1}.
              </span>
              <EntityRefLink
                entity="recipe"
                id={mealRecipe.recipe.id}
                name={mealRecipe.recipe.name}
                bare
                className="font-editorial text-lg"
              />
              {mealRecipe.scale !== 1 ? (
                <span className="rounded-chip bg-well px-1.5 font-mono text-2xs text-muted-foreground tabular-nums">
                  {scaleLabel(mealRecipe.scale)}
                </span>
              ) : null}
            </li>
          ))}
        </ol>
        {leftovers.length > 0 ? (
          <Row align="center" justify="center" gap="xs" wrap>
            <span className="text-xs text-muted-foreground">Leftovers:</span>
            {leftovers.map((prep) => (
              <span
                key={prep.mealRecipeId}
                className="inline-flex items-center gap-1 rounded-chip border border-border px-1.5 py-0.5 text-xs"
              >
                <EntityRefLink
                  entity="recipe"
                  id={prep.recipe.id}
                  name={prep.recipe.name}
                  bare
                />
                <span className="text-muted-foreground">from</span>
                <EntityRefLink
                  entity="meal"
                  id={prep.sourceMeal.id}
                  name={prep.sourceMeal.name ?? prep.sourceMeal.date}
                  bare
                />
              </span>
            ))}
          </Row>
        ) : null}
      </section>
      <section
        aria-label="Diners"
        className="flex flex-col gap-2 border-t border-border pt-4"
      >
        <h3 className="text-center font-editorial text-sm text-muted-foreground italic">
          At the table
        </h3>
        <DinerPortionCards mealId={meal.id} />
      </section>
      <Row justify="center" gap="sm" wrap className="print:hidden">
        <Button type="button" size="sm" onClick={onAddFood}>
          <AddIcon />
          Add food
        </Button>
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={onAddLeftovers}
        >
          <AddIcon />
          Add leftovers
        </Button>
      </Row>
    </article>
  );
}

// ── Overlays ────────────────────────────────────────────────────────────────

function LeftoverOverlays({
  preparation,
  currentMealId,
}: {
  preparation: ReturnType<typeof useMealPreparationController>;
  currentMealId: MealShortcode;
}) {
  const selected = preparation.selectedPreparation;
  return (
    <>
      <Overlay
        open={preparation.sourcePickerOpen}
        onOpenChange={preparation.setSourcePickerOpen}
        title="Add leftovers"
        description="Choose a recipe prepared in another recent meal, including another meal from the same day."
        onCancel={() => {
          preparation.setSourcePickerOpen(false);
          preparation.setSourceSelectionId(null);
        }}
        primary={{
          label: "Continue",
          disabled: preparation.selectedSourceChoice == null,
          onClick: preparation.chooseSource,
        }}
      >
        {preparation.isLoadingSourceChoices ? (
          <LoadingLine align="center" label="Loading prepared recipes…" />
        ) : preparation.sourceChoices.length ? (
          <Picker
            mode="choose"
            options={preparation.sourceChoices.map(({ value, label }) => ({
              value,
              label,
            }))}
            value={preparation.selectedSourceChoice?.value ?? null}
            onValueChange={preparation.setSourceSelectionId}
            label="Prepared recipe"
            placeholder="Choose a prepared recipe"
          />
        ) : (
          <Description>
            No prepared recipes are available from another recent meal.
          </Description>
        )}
      </Overlay>
      {selected ? (
        <PortionSheet
          source={selected}
          currentMealId={currentMealId}
          targetMeals={preparation.targetMeals}
          eaters={preparation.eaters}
          open
          onOpenChange={(open) => {
            if (!open) preparation.closePreparation();
          }}
          isSaving={preparation.isSaving}
          onSave={preparation.save}
          isUpdatingDecisions={preparation.isUpdatingDecisions}
          onUpdateDecisions={(decisions) =>
            preparation.setDecisionReview({
              mealId: selected.sourceMeal.id,
              mealRecipeId: selected.mealRecipeId,
              previous: selected.decisions,
              decisions,
            })
          }
        />
      ) : null}
      {preparation.decisionReview && (
        <PreparationDecisionImpact
          request={preparation.decisionReview}
          onDismiss={() => preparation.setDecisionReview(null)}
          onSave={preparation.saveDecisions}
        />
      )}
    </>
  );
}

/**
 * The meal's curated Summary lens. Matrix (default for planned meals) is the
 * shopping workbench: recipe scale steppers, per-diner macros, and a local
 * Have/Buy matrix that recalculates the checkout. Menu (default once the meal
 * is past) is the warm tasting-menu card of what was served and who ate it.
 */
export const MealSummary: EntitySummaryComponent<"meal"> = ({
  record: meal,
  onOpenFullRecord,
  fullRecordLinks,
}) => {
  const today = useHouseholdToday();
  const [chosenMode, setChosenMode] = useState<MealSummaryMode | null>(null);
  const defaultMode: MealSummaryMode =
    today != null && meal.date < today ? "menu" : "matrix";
  const mode = chosenMode ?? defaultMode;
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
  const leftovers = useMemo(
    () =>
      (preparation.view?.preparations ?? []).filter(
        (prep) => prep.sourceMeal.id !== meal.id,
      ),
    [preparation.view?.preparations, meal.id],
  );

  return (
    <Stack gap="lg" className="min-w-0">
      <Row
        align="center"
        justify="between"
        gap="sm"
        wrap
        className="print:hidden"
      >
        <Picker
          mode="segmented"
          label="Meal summary view"
          options={MODE_OPTIONS}
          value={mode}
          onValueChange={(next) => {
            if (next === "matrix" || next === "menu") setChosenMode(next);
          }}
        />
        {mode === "matrix" ? (
          <Row align="center" gap="sm">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={preparation.beginAddPreparedPortion}
            >
              <AddIcon />
              Add leftovers
            </Button>
            <Button
              type="button"
              size="sm"
              onClick={() => setAddFoodOpen(true)}
            >
              <AddIcon />
              Add food
            </Button>
          </Row>
        ) : null}
      </Row>
      <div className="min-w-0">
        {mode === "matrix" ? (
          <MealMatrixMode meal={meal} />
        ) : (
          <MealMenuMode
            meal={meal}
            leftovers={leftovers}
            onAddFood={() => setAddFoodOpen(true)}
            onAddLeftovers={preparation.beginAddPreparedPortion}
          />
        )}
      </div>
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
      <LeftoverOverlays preparation={preparation} currentMealId={meal.id} />
    </Stack>
  );
};
