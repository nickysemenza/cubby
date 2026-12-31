import type { ProductShortcode } from "@cubby/schemas/identifiers";
import { hasKnownEstimate } from "@cubby/schemas/nutrition";
import type { RecipeDecisions } from "@cubby/schemas/recipe-shared";
import { getNutrientValueByKey } from "@cubby/schemas/usda-food";
import { useQueries, useQuery } from "@tanstack/react-query";

import { hasMissingAlternatives } from "~/domains/meal/intake-evidence";
import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { useRecipeCostingData } from "~/entity/hooks/use-recipe-costing-data";
import { Picker } from "~/entity/picker/picker";
import { recipe } from "~/integrations/tanstack-query/generated/domains/recipe.gen";
import { productEvidence } from "~/lib/label-nutrition";
import { productServingGrams } from "~/lib/meal-food-nutrition";
import { formatCurrency } from "~/lib/number-format";
import { formatKcal } from "~/lib/nutrition-format";
import { formatDisplayQuantity } from "~/lib/quantity-presentation";
import type { RecipeCostingIngredient } from "~/lib/recipe-costing";
import {
  applySubRecipeDecision,
  resolveRecipeDecisions,
} from "~/lib/recipe-decisions";
import { Alert, AlertDescription } from "~/ui/primitives/alert";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import { LoadingLine } from "~/ui/primitives/loading-line";
import { Disclosure } from "~/ui/surfaces/disclosure";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

import type { MealPreparation } from "./types";

export function MealRecipeProductChoices({
  source,
  decisions = source.decisions,
  disabled,
  onUpdate,
}: {
  source: MealPreparation;
  decisions?: RecipeDecisions;
  disabled: boolean;
  onUpdate: (decisions: RecipeDecisions) => void | Promise<void>;
}) {
  const { data, isPending, isError } = useQuery(
    recipe.getManyByIDs.queryOptions({ ids: [source.recipe.id] }),
  );
  const {
    ingMap,
    recipeMap,
    isLoading,
    isError: ingredientsFailed,
  } = useRecipeCostingData(data ?? [], decisions);
  if (isPending || isLoading || !ingMap) {
    return <LoadingLine label="Loading linked products…" />;
  }
  const root = data?.[0];
  if (isError || ingredientsFailed || !root) {
    return (
      <Alert variant="destructive">
        <AlertDescription>
          Couldn't load the recipe ingredients.
        </AlertDescription>
      </Alert>
    );
  }

  const { resolvedByPath } = resolveRecipeDecisions(root, recipeMap, decisions);
  const sectionByLineId = new Map(
    [root, ...Object.values(recipeMap)].flatMap((graph) =>
      graph.sections.flatMap((section) =>
        section.ingredients.map((line) => [line.id, section.name] as const),
      ),
    ),
  );
  const lines = [...resolvedByPath].flatMap(([path, line]) => {
    if (line.kind !== "ingredient" || line.excluded) return [];
    const ingredient = ingMap[line.targetId];
    const products = ingredient?.product ?? [];
    const savedProduct = decisions?.[path]?.productId;
    if (!savedProduct && products.length === 0) return [];
    const parentSeparator = path.lastIndexOf("/");
    const parent =
      parentSeparator < 0
        ? undefined
        : resolvedByPath.get(path.slice(0, parentSeparator));
    const amounts = line.amounts.map(({ value, unit, upperValue }) =>
      upperValue == null
        ? formatDisplayQuantity(value, unit)
        : `${formatDisplayQuantity(value, null)}–${formatDisplayQuantity(upperValue, unit)}`,
    );
    const section = sectionByLineId.get(path.slice(parentSeparator + 1));
    const context = [parent?.name, section, ...amounts]
      .filter(Boolean)
      .join(" · ");
    return [
      {
        path,
        line,
        products,
        savedProduct,
        context,
        name: ingredient?.name ?? line.name,
      },
    ];
  });
  if (lines.length === 0) {
    return (
      <Description>
        No products are linked to the ingredients used in this batch.
      </Description>
    );
  }

  const pathsByLabel = new Map<string, string[]>();
  for (const { line, path, context } of lines) {
    const label = `${line.targetId}/${context}`;
    const paths = pathsByLabel.get(label);
    if (paths) paths.push(path);
    else pathsByLabel.set(label, [path]);
  }

  const setProduct = (
    path: string,
    productId: ProductShortcode | undefined,
  ) => {
    const next = applySubRecipeDecision(
      decisions ?? {},
      [],
      path,
      { productId },
      "single",
    );
    void Promise.resolve(onUpdate(next)).catch(() => {
      // SILENT: The mutation controller reports errors and leaves the saved choice visible.
    });
  };

  return (
    <Stack gap="sm">
      <Description>
        Product choices apply to this batch and its leftovers.
      </Description>
      {lines.map(({ path, line, name, products, savedProduct, context }) => {
        const chosen = products.find((product) => product.id === savedProduct);
        const unavailable = savedProduct !== undefined && !chosen;
        const matchingPaths = pathsByLabel.get(`${line.targetId}/${context}`);
        const occurrence =
          matchingPaths && matchingPaths.length > 1
            ? `Line ${matchingPaths.indexOf(path) + 1} of ${matchingPaths.length}`
            : null;
        const detail = [context, occurrence].filter(Boolean).join(" · ");
        return (
          <Stack key={path} gap="xs" className="border-t pt-2">
            <Row align="center" gap="xs" wrap>
              <EntityRefLink
                entity="ingredient"
                id={line.targetId}
                name={name}
              />
              {detail && <Description size="xs">{detail}</Description>}
            </Row>
            {products.length > 0 && (
              <Picker<ProductShortcode>
                mode="choose"
                label={`Product for ${[name, detail].filter(Boolean).join(" · ")}`}
                placeholder={
                  unavailable
                    ? "Saved product unavailable"
                    : "Any linked product"
                }
                options={products
                  .map((product) => ({
                    value: product.id,
                    label: product.name || "Unnamed product",
                    detail: productDetail(product),
                  }))
                  .sort((a, b) => a.label.localeCompare(b.label))}
                value={chosen?.id ?? null}
                clearable
                disabled={disabled}
                onValueChange={(id) => {
                  const product = products.find((option) => option.id === id);
                  if (id === null || product) setProduct(path, product?.id);
                }}
              />
            )}
            {products.length > 0 && (
              <Disclosure keepFolded summary="Product nutrition details">
                <ProductRange
                  source={source}
                  decisions={decisions}
                  path={path}
                  products={products}
                />
              </Disclosure>
            )}
            {unavailable && (
              <Row align="center" gap="xs" wrap>
                <Description size="xs">
                  Saved product is no longer linked.
                </Description>
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  disabled={disabled}
                  onClick={() => setProduct(path, undefined)}
                >
                  Clear saved product
                </Button>
              </Row>
            )}
          </Stack>
        );
      })}
    </Stack>
  );
}

type LinkedProduct = RecipeCostingIngredient["product"][number];

function productDetail(product: LinkedProduct) {
  const label = product.labelNutrition;
  const evidence = productEvidence(label, product.food);
  const kcal = getNutrientValueByKey(evidence.nutrients, "kcal");
  const protein = getNutrientValueByKey(evidence.nutrients, "protein");
  const carbs = getNutrientValueByKey(evidence.nutrients, "carbs");
  const fat = getNutrientValueByKey(evidence.nutrients, "fat");
  const serving = productServingGrams(product);
  const nutrients = [
    kcal != null && formatKcal(kcal),
    protein != null && `${formatDisplayQuantity(protein, "g")} protein`,
    carbs != null && `${formatDisplayQuantity(carbs, "g")} carbs`,
    fat != null && `${formatDisplayQuantity(fat, "g")} fat`,
  ]
    .filter(Boolean)
    .join(" · ");
  const basis =
    evidence.basis === "g"
      ? "100 g"
      : evidence.basis === "ml"
        ? "100 mL"
        : "reported basis";
  return [
    label
      ? (label.source ?? "Nutrition label")
      : product.food && `USDA · ${product.food.foodInfo.description}`,
    nutrients ? `${nutrients} per ${basis}` : "Nutrition unavailable",
    serving != null && `1 serving · ${formatDisplayQuantity(serving, "g")}`,
    product.price != null && `Valuation price ${formatCurrency(product.price)}`,
    product.primaryGtin && `GTIN ${product.primaryGtin}`,
  ]
    .filter(Boolean)
    .join(" · ");
}

function ProductRange({
  source,
  decisions,
  path,
  products,
}: {
  source: MealPreparation;
  decisions: RecipeDecisions | undefined;
  path: string;
  products: LinkedProduct[];
}) {
  const queries = useQueries({
    queries: products.map((product) =>
      recipe.explainCosting.queryOptions({
        id: source.recipe.id,
        decisions: applySubRecipeDecision(
          decisions ?? {},
          [],
          path,
          { productId: product.id },
          "single",
        ),
      }),
    ),
  });
  const scenarios = products.map((product, index) => {
    const estimate = queries[index]?.data?.computed.totals.nutrition.kcal;
    return {
      product,
      failed: queries[index]?.isError,
      range:
        estimate && hasKnownEstimate(estimate)
          ? {
              lower: estimate.lower * source.scale,
              upper: (estimate.upper ?? estimate.lower) * source.scale,
              complete:
                estimate.status === "complete" &&
                !hasMissingAlternatives(estimate),
            }
          : null,
    };
  });
  const complete = scenarios.flatMap(({ product, range }) =>
    range?.complete ? [{ product, ...range }] : [],
  );
  const lower = Math.min(...complete.map((range) => range.lower));
  const upper = Math.max(...complete.map((range) => range.upper));
  const extent = Math.max(upper - lower, 1);
  const namesAt = (end: "lower" | "upper", value: number) =>
    complete
      .filter((range) => range[end] === value)
      .map(({ product }) => product.name || "Unnamed product")
      .join(", ");
  return (
    <Stack gap="sm">
      <Description size="xs">
        Whole-batch calories with each product selected for this ingredient.
        Other choices stay as shown.
      </Description>
      {queries.some((query) => query.isPending) ? (
        <Description as="output">Calculating product ranges…</Description>
      ) : (
        complete.length > 0 && (
          <Description size="xs">
            Lowest complete estimate · {formatKcal(lower)} ·{" "}
            {namesAt("lower", lower)}
            <br />
            Highest complete estimate · {formatKcal(upper)} ·{" "}
            {namesAt("upper", upper)}
          </Description>
        )
      )}
      <ul className="grid gap-2 text-xs">
        {scenarios.map(({ product, range, failed }) => (
          <li key={product.id} className="grid gap-1">
            <EntityRefLink
              entity="product"
              id={product.id}
              name={product.name || "Unnamed product"}
            />
            <Description size="xs">{productDetail(product)}</Description>
            {failed && (
              <Description size="xs">
                Could not calculate this product’s batch estimate.
              </Description>
            )}
            {range && (
              <span>
                {range.lower === range.upper
                  ? formatKcal(range.lower)
                  : `${formatKcal(range.lower)}–${formatKcal(range.upper)}`}
                {!range.complete && " · Partial"}
              </span>
            )}
            {range?.complete && (
              <div aria-hidden="true" className="relative mx-1 h-2">
                <div className="absolute top-1/2 w-full border-t" />
                <div
                  className="absolute top-1/2 h-1.5 min-w-1.5 -translate-y-1/2 rounded-full bg-current"
                  style={{
                    left: `${((range.lower - lower) / extent) * 100}%`,
                    width: `${((range.upper - range.lower) / extent) * 100}%`,
                  }}
                />
              </div>
            )}
          </li>
        ))}
      </ul>
    </Stack>
  );
}
