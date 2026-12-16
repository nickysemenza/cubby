import { fieldValueOf } from "@cubby/schemas/field-envelope";
import {
  type IngredientShortcode,
  type LedgerPartyShortcode,
  type MealShortcode,
  type ProductShortcode,
  type RecipeShortcode,
} from "@cubby/schemas/identifiers";
import type { LedgerPartyOptionsOut } from "@cubby/schemas/ledger-party";
import {
  saveMealFoodInput,
  type MealNutritionFood,
  type MealFoodNutrients,
} from "@cubby/schemas/meal";
import type { MealKind } from "@cubby/schemas/meal-classification";
import { hasKnownEstimate } from "@cubby/schemas/nutrition";
import { getErrorMessage } from "@cubby/schemas/values/error-utils";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useId, useMemo, useState } from "react";
import { toast } from "sonner";

import { entityDetailFor } from "~/entity/entity-detail";
import { useEntityOptions } from "~/entity/hooks/use-entity-options";
import { EntityReferencePicker } from "~/entity/picker/entity-reference-picker";
import { Picker } from "~/entity/picker/picker";
import { meal } from "~/integrations/tanstack-query/generated/domains/meal.gen";
import { calculateFoodAmount } from "~/lib/meal-food-nutrition";
import {
  getAllUnitMappingsFromProduct,
  getIngredientMappings,
} from "~/lib/unit-mapping-utils";
import type { ComboboxItem } from "~/ui/forms/combobox-types";
import type { PickerOption } from "~/ui/forms/picker-option";
import type { Icon } from "~/ui/icon";
import { Checkbox } from "~/ui/primitives/checkbox";
import { Description } from "~/ui/primitives/description";
import { Input } from "~/ui/primitives/input";
import { Overlay } from "~/ui/surfaces/overlay";
import { Stack } from "~/ui/surfaces/stack";

import {
  FoodAmountEditor,
  foodAmountUnits,
  nutritionDisplaySource,
} from "./food-amount-editor";
import { MEAL_MEASURE_ICONS } from "./meal-measurement";

const MACRO_FIELDS = [
  { key: "kcal", label: "Calories (kcal)" },
  { key: "protein", label: "Protein (g)" },
  { key: "carbs", label: "Carbs (g)" },
  { key: "fat", label: "Fat (g)" },
] as const;
const NO_SUGGESTED_UNITS: string[] = [];
type EditableFood = Exclude<MealNutritionFood, { sourceKind: "recipe" }>;
type FoodKind = EditableFood["sourceKind"] | "recipe";
const FOOD_SOURCES = [
  { value: "product", label: "Product" },
  { value: "ingredient", label: "Ingredient" },
  { value: "recipe", label: "Recipe" },
  { value: "manual", label: "Manual" },
] as const satisfies readonly (PickerOption & { value: FoodKind })[];

export function AddFoodDialog(props: {
  mealId: MealShortcode;
  date: string;
  mealKind?: MealKind;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onRecipe?: (recipeId: RecipeShortcode) => void;
  editing?: { food: EditableFood; eaterId: LedgerPartyShortcode };
}) {
  return props.open ? (
    <FoodEntryForm key={props.editing?.food.id ?? props.mealId} {...props} />
  ) : null;
}

function FoodEntryForm({
  mealId,
  date,
  mealKind,
  onOpenChange,
  onRecipe,
  editing,
}: Parameters<typeof AddFoodDialog>[0]) {
  const draft = useFoodDraft(editing);
  const {
    original,
    kind,
    setKind,
    eaterId,
    setEaterId,
    productItem,
    ingredientItem,
    amount,
    name,
    nutrients,
    isEstimate,
  } = draft;
  const [error, setError] = useState<string | null>(null);
  const eaters = useEntityOptions("ledgerParty", { include: ["kind"] });
  const eaterOptions: LedgerPartyOptionsOut | undefined = eaters.items.map(
    (item) => ({
      // SAFETY: `entity: "ledgerParty"` filter options always publish the
      // entity's own branded shortcode as `id`.
      id: item.id as LedgerPartyShortcode,
      name: item.label,
      // SAFETY: `include: ["kind"]` on the `ledgerParty` entity always
      // populates `kind` (see `getFilterOptions`'s `optionKindFor`).
      kind: item.kind!,
    }),
  );
  const options = eaterOptions?.filter((p) => p.kind !== "household");
  const selectedEater =
    eaterId == null ? options?.[0] : options?.find((p) => p.id === eaterId);
  const calculation = useFoodAmount(draft);
  const save = useMutation(
    meal.saveFood.mutationOptions({
      onSuccess: () => {
        toast.success(editing ? "Food updated" : "Food added");
        onOpenChange(false);
      },
      onError: (cause) => setError(getErrorMessage(cause)),
    }),
  );
  const submit = () => {
    if (!draft.amountIsValid) {
      setError(
        kind === "manual"
          ? "Enter a valid serving amount or leave it blank."
          : "Enter a valid food amount.",
      );
      return;
    }
    const common = {
      id: original?.id,
      mealId,
      ledgerPartyId: selectedEater?.id,
      isEstimate,
    };
    const data =
      kind === "product"
        ? {
            ...common,
            sourceKind: kind,
            productId: productItem?.id,
            amount,
          }
        : kind === "ingredient"
          ? {
              ...common,
              sourceKind: kind,
              ingredientId: ingredientItem?.id,
              amount,
            }
          : {
              ...common,
              sourceKind: "manual",
              name,
              amount,
              nutrients: draftNutrients(original, nutrients),
            };
    const parsed = saveMealFoodInput.safeParse(data);
    if (!parsed.success) {
      setError(
        parsed.error.issues[0]?.message ?? "Check the food amount and person.",
      );
      return;
    }
    setError(null);
    save.mutate(parsed.data);
  };
  return (
    <Overlay
      open
      onOpenChange={(open) => {
        if (!save.isPending) onOpenChange(open);
      }}
      title={editing ? "Edit food" : "Add food"}
      description={`For ${date}`}
      onCancel={() => onOpenChange(false)}
      primary={
        kind === "recipe"
          ? undefined
          : {
              label: editing ? "Save changes" : "Add food",
              pending: save.isPending,
              disabled:
                !selectedEater ||
                (kind === "product" && !productItem) ||
                (kind === "ingredient" && !ingredientItem),
              onClick: submit,
            }
      }
      error={error}
    >
      <Stack gap="lg">
        {!editing && (
          <FoodSourceTabs
            kind={kind}
            setKind={setKind}
            mealKind={mealKind}
            draft={draft}
            onRecipe={onRecipe}
            setError={setError}
          />
        )}
        <FoodSourceFields
          kind={kind}
          draft={draft}
          calculation={calculation}
          options={options}
          eaters={eaters}
          selectedEater={selectedEater}
          setEaterId={setEaterId}
          onRecipe={onRecipe}
        />
      </Stack>
    </Overlay>
  );
}

function FoodSourceTabs({
  kind,
  setKind,
  mealKind,
  draft,
  onRecipe,
  setError,
}: {
  kind: FoodKind;
  setKind: (kind: FoodKind) => void;
  mealKind?: MealKind;
  draft: ReturnType<typeof useFoodDraft>;
  onRecipe?: (recipeId: RecipeShortcode) => void;
  setError: (error: string | null) => void;
}) {
  return (
    <Picker
      mode="segmented"
      label="Food source"
      className="w-full *:flex-1"
      options={FOOD_SOURCES.filter(
        (source) => source.value !== "recipe" || onRecipe,
      )}
      value={kind}
      onValueChange={(value) => {
        const source = FOOD_SOURCES.find((option) => option.value === value);
        if (!source) return;
        setKind(source.value);
        draft.setAmountIsValid(
          draft.amount != null || source.value === "manual",
        );
        if (!draft.estimateTouched) {
          draft.setIsEstimate(
            source.value === "manual" &&
              (mealKind === "eating_out" || mealKind === "takeout"),
          );
        }
        setError(null);
      }}
    />
  );
}

function FoodSourceFields({
  kind,
  draft,
  calculation,
  options,
  eaters,
  selectedEater,
  setEaterId,
  onRecipe,
}: {
  kind: FoodKind;
  draft: ReturnType<typeof useFoodDraft>;
  calculation: ReturnType<typeof useFoodAmount>;
  options: LedgerPartyOptionsOut | undefined;
  eaters: Pick<
    ReturnType<typeof useEntityOptions>,
    "isLoading" | "error" | "onRetry"
  >;
  selectedEater: LedgerPartyOptionsOut[number] | undefined;
  setEaterId: (id: LedgerPartyShortcode | null) => void;
  onRecipe?: (recipeId: RecipeShortcode) => void;
}) {
  const estimateId = useId();
  if (kind === "recipe") {
    return (
      <EntityReferencePicker
        entity="recipe"
        value={null}
        setValue={(item) => {
          if (item) onRecipe?.(item.id);
        }}
        label="Recipe"
        placeholder="Find a recipe"
      />
    );
  }
  return (
    <>
      <Picker<LedgerPartyShortcode>
        entity="ledgerParty"
        label="Person"
        items={options ?? []}
        value={selectedEater ?? null}
        setValue={(item) => setEaterId(item?.id ?? null)}
        isLoading={eaters.isLoading}
        error={eaters.error ? getErrorMessage(eaters.error) : null}
        onRetry={eaters.onRetry}
        clearable={false}
      />
      {kind === "product" ? (
        <ProductFields draft={draft} calculation={calculation} />
      ) : kind === "ingredient" ? (
        <IngredientFields draft={draft} calculation={calculation} />
      ) : (
        <ManualFields draft={draft} calculation={calculation} />
      )}
      <label
        htmlFor={estimateId}
        className="flex cursor-pointer items-start gap-2.5 text-sm"
      >
        <Checkbox
          id={estimateId}
          className="mt-0.5"
          checked={draft.isEstimate}
          onCheckedChange={(checked) => {
            draft.setIsEstimate(checked);
            draft.setEstimateTouched(true);
          }}
        />
        <span className="grid gap-0.5">
          <span>Rough estimate</span>
          <span className="text-xs text-muted-foreground">
            Marks totals with ~ without flagging nutrition as missing.
          </span>
        </span>
      </label>
    </>
  );
}

function initialProductItem(
  original: EditableFood | undefined,
): ComboboxItem<ProductShortcode> | null {
  return original?.sourceKind === "product"
    ? { id: original.productId, name: original.name }
    : null;
}

function initialIngredientItem(
  original: EditableFood | undefined,
): ComboboxItem<IngredientShortcode> | null {
  return original?.sourceKind === "ingredient"
    ? { id: original.ingredientId, name: original.name }
    : null;
}

function initialAmount(original: EditableFood | undefined) {
  return (
    original?.amount ??
    (original?.grams == null
      ? null
      : { value: original.grams, unit: "g" as const })
  );
}

function initialAmountIsValid(original: EditableFood | undefined): boolean {
  return (
    original?.amount != null ||
    original?.grams != null ||
    original?.sourceKind === "manual"
  );
}

function initialNutrients(
  original: EditableFood | undefined,
): Partial<Record<(typeof MACRO_FIELDS)[number]["key"], string>> {
  return Object.fromEntries(
    MACRO_FIELDS.map(({ key }) => [
      key,
      original?.sourceKind === "manual"
        ? (original.nutrients[key]?.toString() ?? "")
        : "",
    ]),
  );
}

function useFoodDraft(editing: Parameters<typeof AddFoodDialog>[0]["editing"]) {
  const original = editing?.food;
  const [kind, setKind] = useState<FoodKind>(original?.sourceKind ?? "product");
  const [productItem, setProductItem] = useState(initialProductItem(original));
  const [ingredientItem, setIngredientItem] = useState(
    initialIngredientItem(original),
  );
  const [eaterId, setEaterId] = useState<LedgerPartyShortcode | null>(
    editing?.eaterId ?? null,
  );
  const [amount, setAmount] = useState(initialAmount(original));
  const [amountIsValid, setAmountIsValid] = useState(
    initialAmountIsValid(original),
  );
  const [name, setName] = useState(original?.name ?? "");
  const [nutrients, setNutrients] = useState(initialNutrients(original));
  const [isEstimate, setIsEstimate] = useState(original?.isEstimate ?? false);
  const [estimateTouched, setEstimateTouched] = useState(original != null);

  return {
    original,
    kind,
    setKind,
    productItem,
    setProductItem,
    ingredientItem,
    setIngredientItem,
    eaterId,
    setEaterId,
    amount,
    setAmount,
    amountIsValid,
    setAmountIsValid,
    name,
    setName,
    nutrients,
    setNutrients,
    isEstimate,
    setIsEstimate,
    estimateTouched,
    setEstimateTouched,
  };
}
function useFoodAmount(draft: ReturnType<typeof useFoodDraft>) {
  const product = useQuery(
    entityDetailFor("product").queryOptions(draft.productItem?.id ?? "", {
      enabled: draft.kind === "product" && draft.productItem != null,
    }),
  );
  const ingredient = useQuery(
    entityDetailFor("ingredient").queryOptions(draft.ingredientItem?.id ?? "", {
      enabled: draft.kind === "ingredient" && draft.ingredientItem != null,
    }),
  );
  const source = useMemo(
    () =>
      draft.kind === "product" && product.data
        ? ({
            kind: "product",
            product: {
              ...product.data,
              food: fieldValueOf(product.data.fields.food) ?? null,
              price: fieldValueOf(product.data.fields.price) ?? null,
            },
          } as const)
        : draft.kind === "ingredient" && ingredient.data
          ? ({
              kind: "ingredient",
              ingredient: {
                ...ingredient.data,
                product: ingredient.data.product.map((nested) => ({
                  ...nested,
                  food: fieldValueOf(nested.fields.food) ?? null,
                  price: fieldValueOf(nested.fields.price) ?? null,
                })),
              },
            } as const)
          : draft.kind === "manual"
            ? ({
                kind: "manual",
                nutrients: draftNutrients(draft.original, draft.nutrients),
              } as const)
            : null,
    [
      draft.kind,
      draft.nutrients,
      draft.original,
      ingredient.data,
      product.data,
    ],
  );
  const estimate =
    draft.amount && source ? calculateFoodAmount(draft.amount, source) : null;
  const suggestedUnits = useMemo(
    () =>
      source?.kind === "product"
        ? foodAmountUnits(getAllUnitMappingsFromProduct(source.product))
        : source?.kind === "ingredient"
          ? foodAmountUnits(getIngredientMappings(source.ingredient))
          : NO_SUGGESTED_UNITS,
    [source],
  );

  return { product, ingredient, estimate, suggestedUnits };
}
function draftNutrients(
  original: EditableFood | undefined,
  values: ReturnType<typeof useFoodDraft>["nutrients"],
): MealFoodNutrients {
  let result: MealFoodNutrients = {};
  if (original?.sourceKind === "manual") result = { ...original.nutrients };
  for (const { key } of MACRO_FIELDS) {
    const text = values[key];
    if (text?.trim()) result[key] = Number(text);
    else delete result[key];
  }
  return result;
}
function FoodField({
  label,
  icon: FieldIcon,
  value,
  onChange,
  numeric = true,
  placeholder,
}: {
  label: string;
  /** A macro field's glyph, muted before the label. */
  icon?: Icon;
  value: string;
  onChange: (value: string) => void;
  numeric?: boolean;
  placeholder?: string;
}) {
  const id = useId();
  return (
    <div className="grid gap-2 text-sm">
      <label htmlFor={id} className="flex items-center gap-1.5">
        {FieldIcon ? (
          <FieldIcon
            className="size-3.5 shrink-0 text-muted-foreground"
            aria-hidden
          />
        ) : null}
        {label}
      </label>
      <Input
        id={id}
        className="min-h-11"
        type={numeric ? "number" : "text"}
        inputMode={numeric ? "decimal" : "text"}
        min={numeric ? "0" : undefined}
        step={numeric ? "any" : undefined}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        placeholder={placeholder}
      />
    </div>
  );
}
function ProductFields({
  draft,
  calculation,
}: {
  draft: ReturnType<typeof useFoodDraft>;
  calculation: ReturnType<typeof useFoodAmount>;
}) {
  const { product, estimate, suggestedUnits } = calculation;
  return (
    <>
      <EntityReferencePicker
        entity="product"
        creatable
        value={draft.productItem}
        setValue={draft.setProductItem}
        label="Product"
        placeholder="Find a packaged food"
      />
      {product.error && (
        <p role="alert" className="text-sm text-destructive">
          {getErrorMessage(product.error)}
        </p>
      )}
      <FoodAmountEditor
        amount={draft.amount}
        onChange={draft.setAmount}
        onValidityChange={draft.setAmountIsValid}
        sourceKind="product"
        key={draft.productItem?.id}
        food={product.data && fieldValueOf(product.data.fields.food)}
        suggestedUnits={suggestedUnits}
        estimate={estimate}
        nutritionProvenance={nutritionDisplaySource(
          product.data?.nutritionDisplay,
        )}
        nutritionUnavailable={
          !!product.data &&
          (!estimate || !hasKnownEstimate(estimate.totals.nutrition.kcal))
        }
        nutritionFix={
          draft.productItem
            ? { kind: "product", productId: draft.productItem.id }
            : undefined
        }
      />
    </>
  );
}

function IngredientFields({
  draft,
  calculation,
}: {
  draft: ReturnType<typeof useFoodDraft>;
  calculation: ReturnType<typeof useFoodAmount>;
}) {
  const ingredient = calculation.ingredient.data;
  const nutritionProduct =
    ingredient?.product.length === 1 ? ingredient.nutritionProduct : null;
  return (
    <>
      <EntityReferencePicker
        entity="ingredient"
        creatable
        value={draft.ingredientItem}
        setValue={draft.setIngredientItem}
        label="Ingredient"
        placeholder="Find an ingredient"
      />
      {calculation.ingredient.error && (
        <p role="alert" className="text-sm text-destructive">
          {getErrorMessage(calculation.ingredient.error)}
        </p>
      )}
      <FoodAmountEditor
        amount={draft.amount}
        onChange={draft.setAmount}
        onValidityChange={draft.setAmountIsValid}
        sourceKind="ingredient"
        suggestedUnits={calculation.suggestedUnits}
        estimate={calculation.estimate}
        calories={
          ingredient && ingredient.product.length > 1
            ? calculation.estimate?.totals.nutrition.kcal
            : undefined
        }
        nutritionProvenance={nutritionDisplaySource(nutritionProduct?.display)}
        nutritionUnavailable={
          !!calculation.ingredient.data &&
          (!calculation.estimate ||
            !hasKnownEstimate(calculation.estimate.totals.nutrition.kcal))
        }
        nutritionFix={
          nutritionProduct
            ? {
                kind: "product",
                productId: nutritionProduct.productId,
              }
            : draft.ingredientItem
              ? { kind: "ingredient", ingredientId: draft.ingredientItem.id }
              : undefined
        }
      />
    </>
  );
}

function ManualFields({
  draft,
  calculation,
}: {
  draft: ReturnType<typeof useFoodDraft>;
  calculation: ReturnType<typeof useFoodAmount>;
}) {
  return (
    <>
      <FoodField
        label="Food name"
        numeric={false}
        value={draft.name}
        onChange={draft.setName}
        placeholder="e.g. Yogurt with fruit"
      />
      <FoodAmountEditor
        amount={draft.amount}
        onChange={draft.setAmount}
        onValidityChange={draft.setAmountIsValid}
        sourceKind="manual"
        nutritionProvenance={{ source: "manual", detail: null, usda: null }}
        estimate={calculation.estimate}
        label="Serving amount"
        required={false}
      />
      <Description>
        Macros for this entered serving. Leave unknown values blank.
      </Description>
      <div className="grid grid-cols-2 gap-4">
        {MACRO_FIELDS.map(({ key, label }) => (
          <FoodField
            key={key}
            label={label}
            icon={MEAL_MEASURE_ICONS[key]}
            value={draft.nutrients[key] ?? ""}
            onChange={(value) =>
              draft.setNutrients((current) => ({ ...current, [key]: value }))
            }
          />
        ))}
      </div>
    </>
  );
}
