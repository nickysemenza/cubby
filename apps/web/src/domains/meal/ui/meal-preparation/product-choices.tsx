import type { ProductShortcode } from "@cubby/schemas/identifiers";
import type { RecipeDecisions } from "@cubby/schemas/recipe-shared";
import { useQuery } from "@tanstack/react-query";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { useRecipeCostingData } from "~/entity/hooks/use-recipe-costing-data";
import { Picker } from "~/entity/picker/picker";
import { recipe } from "~/integrations/tanstack-query/generated/domains/recipe.gen";
import {
  applySubRecipeDecision,
  resolveRecipeDecisions,
} from "~/lib/recipe-decisions";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

import { formatAmount } from "../meal-format";
import type { MealPreparation } from "./types";

export function MealRecipeProductChoices({
  source,
  disabled,
  onUpdate,
}: {
  source: MealPreparation;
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
  } = useRecipeCostingData(data ?? [], source.decisions);
  if (isPending || isLoading || !ingMap) {
    return <Description as="output">Loading linked products…</Description>;
  }
  const root = data?.[0];
  if (isError || ingredientsFailed || !root) {
    return <Description>Could not load the recipe ingredients.</Description>;
  }

  const { resolvedByPath } = resolveRecipeDecisions(
    root,
    recipeMap,
    source.decisions,
  );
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
    const savedProduct = source.decisions?.[path]?.productId;
    if (!savedProduct && products.length === 0) return [];
    const parentSeparator = path.lastIndexOf("/");
    const parent =
      parentSeparator < 0
        ? undefined
        : resolvedByPath.get(path.slice(0, parentSeparator));
    const amounts = line.amounts.map(({ value, unit, upperValue }) =>
      upperValue == null
        ? formatAmount(value, unit)
        : `${formatAmount(value, null)}–${formatAmount(upperValue, unit)}`,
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
      source.decisions ?? {},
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
