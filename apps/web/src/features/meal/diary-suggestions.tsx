import type {
  DiaryFoodDraft,
  DiaryRecipeSuggestion,
  DiarySuggestionsOut,
} from "@cubby/schemas/diary";
import type { MealFoodAmount } from "@cubby/schemas/meal";
import { countLabel } from "@cubby/shared/pluralize";
import { useState } from "react";

import { formatCount } from "~/lib/number-format";
import { NumberInput } from "~/ui/forms/number-input";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { LoadingLine } from "~/ui/primitives/loading-line";

import { FoodAmountEditor, formatFoodAmount } from "./food-amount-editor";
import { amountRange } from "./meal-measurement";
import { recentPreparationText } from "./recipe-log-editor";

type DiarySuggestionSelection = {
  key: string;
  name: string;
  draft: DiaryFoodDraft;
  amount: MealFoodAmount | null;
};

export function DiarySuggestions({
  data,
  isLoading,
  isSubmitting,
  memberName,
  maxEntries,
  onSave,
  onPickRecipe,
  foodCues,
}: {
  data: DiarySuggestionsOut | undefined;
  isLoading: boolean;
  isSubmitting: boolean;
  memberName: string | undefined;
  maxEntries: number;
  foodCues?: ReadonlyMap<string, string>;
  onPickRecipe?: (recipe: DiaryRecipeSuggestion) => void;
  onSave: (items: readonly DiarySuggestionSelection[]) => Promise<boolean>;
}) {
  const [selection, setSelection] = useState<DiarySuggestionSelection[]>([]);
  const recipes = onPickRecipe ? (data?.recipeSuggestions ?? []) : [];
  const selected = new Set(selection.map((item) => item.key));

  const toggle = (entry: DiarySuggestionSelection) => {
    setSelection((current) =>
      current.some((item) => item.key === entry.key)
        ? current.filter((item) => item.key !== entry.key)
        : [...current, entry],
    );
  };

  const updateAmount = (key: string, amount: MealFoodAmount | null) => {
    setSelection((items) =>
      items.map((item) => (item.key === key ? { ...item, amount } : item)),
    );
  };

  if (isLoading && selection.length === 0)
    return <LoadingLine label="Finding usual foods…" />;
  if (!data && selection.length === 0) return null;
  if (
    data?.foods.length === 0 &&
    data.combinations.length === 0 &&
    recipes.length === 0 &&
    selection.length === 0
  )
    return null;

  const canSave =
    selection.length > 0 &&
    selection.length <= maxEntries &&
    selection.every(
      ({ draft, amount }) =>
        (draft.sourceKind === "manual" && !draft.amount) || amount != null,
    );
  return (
    <section
      aria-label="Suggested foods"
      className="grid gap-2 border-y border-border py-3"
    >
      <h3 className="text-sm font-semibold">
        Usual foods{memberName ? ` for ${memberName}` : ""}
      </h3>
      {data?.foods.length ? (
        <ul className="grid gap-1.5 sm:grid-cols-2">
          {data.foods.map((food) => (
            <li key={food.key} className="min-w-0">
              <Button
                type="button"
                size="sm"
                variant={selected.has(food.key) ? "secondary" : "outline"}
                aria-pressed={selected.has(food.key)}
                className="h-auto w-full min-w-0 justify-start py-1 text-left"
                disabled={isSubmitting}
                onClick={() =>
                  toggle({
                    key: food.key,
                    name: food.name,
                    draft: food.draft,
                    amount: food.usualAmount ?? food.draft.amount,
                  })
                }
              >
                <span className="min-w-0 whitespace-normal">
                  <span className="block break-words">{food.name}</span>{" "}
                  <span className="block text-2xs font-normal text-muted-foreground">
                    {[
                      food.usualAmount
                        ? formatFoodAmount(food.usualAmount)
                        : null,
                      food.source.sourceKind === "product"
                        ? foodCues?.get(food.source.productId)
                        : food.source.sourceKind === "ingredient"
                          ? foodCues?.get(food.source.ingredientId)
                          : null,
                      food.source.sourceKind === "manual" &&
                      food.source.nutrients.kcal != null
                        ? `${formatCount(food.source.nutrients.kcal, 0)} kcal`
                        : null,
                      food.inventory == null
                        ? null
                        : food.inventory.onHand
                          ? "In stock"
                          : "No stock recorded",
                      food.timesInMealType > 1
                        ? countLabel(food.timesInMealType, "time") +
                          " in this slot"
                        : null,
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </span>
                </span>
              </Button>
            </li>
          ))}
        </ul>
      ) : null}
      {recipes.length > 0 && (
        <ul className="grid gap-1.5 sm:grid-cols-2">
          {recipes.map((recipe) => (
            <li key={recipe.recipeId}>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-auto w-full justify-start py-1 text-left whitespace-normal"
                disabled={isSubmitting}
                onClick={() => onPickRecipe?.(recipe)}
              >
                <span className="grid gap-0.5">
                  <span className="flex flex-wrap items-center gap-1">
                    {recipe.name}
                    {recipe.recentPreparation && (
                      <Badge size="xs" variant="secondary">
                        Leftovers
                      </Badge>
                    )}
                  </span>
                  {recipe.recentPreparation && (
                    <span className="text-2xs font-normal text-muted-foreground">
                      {recentPreparationText(recipe.recentPreparation)}
                    </span>
                  )}
                  <span className="text-2xs font-normal text-muted-foreground">
                    {[
                      recipe.usualAmount &&
                        `Usually ${formatFoodAmount(recipe.usualAmount)}`,
                      recipe.kcalPerServing != null &&
                        `${amountRange(recipe.kcalPerServing, recipe.kcalPerServingUpper ?? recipe.kcalPerServing, 0).text} kcal per serving`,
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </span>
                </span>
              </Button>
            </li>
          ))}
        </ul>
      )}
      {data?.combinations.length ? (
        <div className="grid gap-1">
          <h4 className="text-xs font-medium text-muted-foreground">
            Logged together
          </h4>
          {data.combinations.map((combo) => (
            <Button
              key={combo.key}
              type="button"
              size="sm"
              variant="ghost"
              className="h-auto justify-start py-1 text-left whitespace-normal"
              disabled={isSubmitting}
              onClick={() =>
                setSelection(
                  combo.drafts.map((draft, index) => ({
                    key: combo.foods[index]?.key ?? `${combo.key}-${index}`,
                    name: combo.foods[index]?.name ?? combo.name,
                    draft,
                    amount: draft.amount,
                  })),
                )
              }
            >
              {combo.name}
              <span className="shrink-0 text-2xs text-muted-foreground">
                {countLabel(combo.timesLogged, "time")}
              </span>
            </Button>
          ))}
        </div>
      ) : null}
      {selection.length > 0 ? (
        <div className="grid gap-2 border-t border-border pt-2">
          <h4 className="text-xs font-medium">Selected foods</h4>
          {selection.map((item) => {
            const usualAmount = item.draft.amount;
            return (
              <div key={item.key} className="flex flex-wrap items-end gap-x-3">
                <div className="min-w-28 flex-1 self-center text-sm break-words">
                  {item.name}
                </div>
                <fieldset disabled={isSubmitting} className="min-w-0 flex-1">
                  {item.draft.sourceKind === "manual" ? (
                    usualAmount ? (
                      <NumberInput
                        aria-label={`${item.name} amount`}
                        endAdornment={usualAmount.unit}
                        min={0}
                        step="any"
                        value={item.amount?.value ?? null}
                        onValueChange={(value) =>
                          updateAmount(
                            item.key,
                            value != null && value > 0
                              ? { value, unit: usualAmount.unit }
                              : null,
                          )
                        }
                      />
                    ) : null
                  ) : (
                    <FoodAmountEditor
                      amount={item.amount}
                      label={`${item.name} amount`}
                      sourceKind={item.draft.sourceKind}
                      onChange={(amount) => updateAmount(item.key, amount)}
                    />
                  )}
                </fieldset>
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  disabled={isSubmitting}
                  aria-label={`Remove ${item.name}`}
                  onClick={() => toggle(item)}
                >
                  Remove
                </Button>
              </div>
            );
          })}
          {selection.length > maxEntries ? (
            <p role="alert" className="text-xs text-warning-ink">
              Select up to {maxEntries} foods per save.
            </p>
          ) : null}
          <Button
            type="button"
            className="justify-self-end"
            disabled={!canSave || isSubmitting}
            onClick={() =>
              void onSave(selection).then((saved) => {
                if (saved) setSelection([]);
              })
            }
          >
            {isSubmitting
              ? "Saving…"
              : `Log ${countLabel(selection.length, "food")}`}
          </Button>
        </div>
      ) : null}
    </section>
  );
}
