import type { RecipeAvailability } from "@cubby/schemas/availability";
import { hashKey, useSuspenseQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { cn } from "cn";

import { entityDetailLink } from "~/entity/entities";
import { recipeAvailability } from "~/integrations/tanstack-query/generated/domains/recipeAvailability.gen";
import { EmptyState } from "~/ui/feedback/empty-state";
import { QuerySection } from "~/ui/feedback/query-section";
import { Grid } from "~/ui/layout/grid";
import { Panel } from "~/ui/layout/panel";
import { Row } from "~/ui/layout/row";
import { Stack } from "~/ui/layout/stack";
import { Button } from "~/ui/primitives/button";
import { Skeleton } from "~/ui/primitives/skeleton";
import { Badge } from "~/ui/reui/badge";
import { Description } from "~/ui/text/description";

import { AddToMeal } from "./add-to-meal";
import {
  type MealSuggestionFilter,
  mealSuggestionFilters,
} from "./meal-search";

const PLACEHOLDER_CARDS = 6;
const NAME_WIDTHS = ["w-3/5", "w-2/5", "w-1/2"];

function activeSuggestionFilter(filter: MealSuggestionFilter) {
  return (
    mealSuggestionFilters.find((f) => f.value === filter) ??
    mealSuggestionFilters[0]
  );
}

/** The filter's read; the route loader starts the same one. */
export function makeableQueryOptions(filter: MealSuggestionFilter) {
  return recipeAvailability.getMakeable.queryOptions({
    minCoverage: activeSuggestionFilter(filter).minCoverage,
  });
}

interface MealSuggestionsPageProps {
  filter: MealSuggestionFilter;
  onFilterChange: (filter: MealSuggestionFilter) => void;
}

export function MealSuggestionsPage({
  filter,
  onFilterChange,
}: MealSuggestionsPageProps) {
  const activeFilter = activeSuggestionFilter(filter);
  const options = makeableQueryOptions(filter);

  return (
    <Stack>
      <Row align="center" wrap gap="sm">
        {mealSuggestionFilters.map((f) => (
          <Button
            key={f.label}
            type="button"
            size="sm"
            variant={activeFilter.value === f.value ? "default" : "outline"}
            onClick={() => onFilterChange(f.value)}
          >
            {f.label}
          </Button>
        ))}
      </Row>

      {/* Keyed by the read: another filter shows its own placeholder, never
          the previous filter's recipes. */}
      <QuerySection
        key={hashKey(options.queryKey)}
        title="recipe suggestions"
        fallback={<RecipeCoveragePlaceholder />}
      >
        <RecipeCoverageCards options={options} />
      </QuerySection>
    </Stack>
  );
}

function RecipeCoverageCards({
  options,
}: {
  options: ReturnType<typeof makeableQueryOptions>;
}) {
  const { data } = useSuspenseQuery(options);
  if (data.recipes.length === 0)
    return (
      <EmptyState size="page" description="Try lowering the coverage filter.">
        No recipes match
      </EmptyState>
    );
  return (
    <>
      <Grid cols="cards3">
        {data.recipes.map((recipe) => (
          <RecipeCoverageCard key={recipe.recipeId} recipe={recipe} />
        ))}
      </Grid>
      {data.truncated && (
        <Description size="xs">
          Only the first {data.candidateCap} recipes were considered.
        </Description>
      )}
    </>
  );
}

/** Recipe cards as static boxes: name and verdict, coverage, the add action. */
function RecipeCoveragePlaceholder() {
  return (
    <Grid
      as="section"
      cols="cards3"
      aria-busy="true"
      aria-label="Checking what you can make…"
    >
      {Array.from({ length: PLACEHOLDER_CARDS }, (_, index) => (
        <Panel key={index} tone="default" className="space-y-2 p-3">
          <Row align="start" justify="between" gap="sm">
            <Skeleton
              className={cn("h-4", NAME_WIDTHS[index % NAME_WIDTHS.length])}
            />
            <Skeleton className="h-5 w-14" />
          </Row>
          <Skeleton className="h-3 w-36" />
          <Row justify="end">
            <Skeleton className="h-8 w-28" />
          </Row>
        </Panel>
      ))}
    </Grid>
  );
}

/**
 * Each missing ingredient links to the workbench on that ingredient, scoped to
 * this recipe, where its product mapping and conversions get fixed. A sibling
 * of the card's recipe link, not a child: anchors cannot nest.
 */
function MissingIngredients({
  recipeId,
  missing,
  ingredients,
}: {
  recipeId: string;
  missing: readonly string[];
  ingredients: RecipeAvailability["ingredients"];
}) {
  const idByName = new Map(
    ingredients.flatMap((row) =>
      row.ingredientId ? [[row.name, row.ingredientId] as const] : [],
    ),
  );
  return (
    <Description as="span" size="xs">
      Need:{" "}
      {missing.map((name, index) => {
        const ingredientId = idByName.get(name);
        return (
          <span key={name}>
            {index > 0 && ", "}
            {ingredientId ? (
              <Link
                to="/ingredients/workbench"
                search={{ focus: ingredientId, recipe: recipeId }}
                className="underline underline-offset-2 hover:text-foreground"
              >
                {name}
              </Link>
            ) : (
              name
            )}
          </span>
        );
      })}
    </Description>
  );
}

function RecipeCoverageCard({ recipe }: { recipe: RecipeAvailability }) {
  const assumedNames = [
    ...new Set(
      recipe.ingredients
        .filter((row) => row.availabilitySource === "assumed")
        .map((row) => row.name),
    ),
  ];
  const hasIncompleteInformation =
    recipe.unexpandedSubRecipes > 0 ||
    recipe.ingredients.some((row) => row.quantityIssues.length > 0);
  const ready = recipe.coverage >= 1 && !hasIncompleteInformation;
  const pct = Math.round(recipe.coverage * 100);

  // The card body is the recipe link; the footer holds "Add to meal" as a
  // sibling so planning doesn't hijack card navigation.
  return (
    <Panel
      tone="default"
      className="space-y-2 p-3 transition-colors hover:bg-muted/50"
    >
      <Link
        {...entityDetailLink("recipe", recipe.recipeId)}
        className="flex flex-col gap-2"
      >
        <Row align="start" justify="between" gap="sm">
          <span className="font-medium">{recipe.recipeName}</span>
          <Badge variant={ready ? "default" : "secondary"}>
            {ready
              ? "Ready"
              : recipe.missing.length > 0
                ? `Missing ${recipe.missing.length}`
                : "Review recipe"}
          </Badge>
        </Row>
        <Description as="span" size="xs">
          {recipe.availableIngredients}/{recipe.totalIngredients} ingredients
          {recipe.totalIngredients > 0 ? ` · ${pct}%` : ""}
        </Description>
        {assumedNames.length > 0 && (
          <Description as="span" size="xs">
            Staples assumed: {assumedNames.join(", ")}
          </Description>
        )}
        {hasIncompleteInformation && (
          <Description as="span" size="xs" className="text-warning-ink">
            Recipe information needs review.
          </Description>
        )}
      </Link>
      {recipe.missing.length > 0 && (
        <MissingIngredients
          recipeId={recipe.recipeId}
          missing={recipe.missing}
          ingredients={recipe.ingredients}
        />
      )}
      <Row justify="end">
        <AddToMeal recipeId={recipe.recipeId} recipeName={recipe.recipeName} />
      </Row>
    </Panel>
  );
}
