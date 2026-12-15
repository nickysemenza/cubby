import type { RecipeAvailability } from "@cubby/schemas/availability";
import { useSuspenseQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { cn } from "cn";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { entityDetailLink } from "~/entity/entities";
import { recipeAvailability } from "~/integrations/tanstack-query/generated/domains/recipeAvailability.gen";
import { Picker } from "~/ui/forms/picker";
import { Badge } from "~/ui/primitives/badge";
import { Description } from "~/ui/primitives/description";
import { EmptyState } from "~/ui/primitives/empty-state";
import { QuerySection } from "~/ui/primitives/query-section";
import { Skeleton } from "~/ui/primitives/skeleton";
import { Grid } from "~/ui/surfaces/grid";
import { Panel } from "~/ui/surfaces/panel";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

import { AddToMeal } from "./add-to-meal";
import {
  type MealSuggestionFilter,
  mealSuggestionFilters,
  suggestionsAtCoverage,
} from "./meal-search";

const PLACEHOLDER_CARDS = 6;
const NAME_WIDTHS = ["w-3/5", "w-2/5", "w-1/2"];

function activeSuggestionFilter(filter: MealSuggestionFilter) {
  return (
    mealSuggestionFilters.find((f) => f.value === filter) ??
    mealSuggestionFilters[0]
  );
}

/**
 * The one ranked read every readiness filter draws from; the route loader
 * starts the same one. Filters narrow it locally (see `suggestionsAtCoverage`),
 * so switching them never re-scores the candidate pool.
 */
export function makeableQueryOptions() {
  return recipeAvailability.getMakeable.queryOptions({});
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

  return (
    <Stack>
      <Picker
        mode="segmented"
        label="Recipe readiness"
        options={mealSuggestionFilters}
        value={activeFilter.value}
        onValueChange={(value) => {
          const next = mealSuggestionFilters.find((f) => f.value === value);
          if (next) onFilterChange(next.value);
        }}
      />

      <QuerySection
        title="recipe suggestions"
        fallback={<RecipeCoveragePlaceholder />}
      >
        <RecipeCoverageCards minCoverage={activeFilter.minCoverage} />
      </QuerySection>
    </Stack>
  );
}

function RecipeCoverageCards({ minCoverage }: { minCoverage: number }) {
  const { data } = useSuspenseQuery(makeableQueryOptions());
  const recipes = suggestionsAtCoverage(data.recipes, minCoverage);
  // A capped pool can hide matches, so the cap is stated with or without them.
  if (recipes.length === 0)
    return (
      <EmptyState
        size="page"
        description={
          data.truncated
            ? `Try lowering the coverage filter. Only the first ${data.candidateCap} recipes were considered.`
            : "Try lowering the coverage filter."
        }
      >
        No recipes match
      </EmptyState>
    );
  return (
    <>
      <Grid cols="cards3">
        {recipes.map((recipe) => (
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
  missing,
  ingredients,
}: {
  missing: readonly string[];
  ingredients: RecipeAvailability["ingredients"];
}) {
  const idByName = new Map(
    ingredients.flatMap((row) =>
      row.ingredientId ? [[row.name, row.ingredientId] as const] : [],
    ),
  );
  return (
    <Description
      as="div"
      size="xs"
      className="flex flex-wrap items-baseline gap-x-1 gap-y-0.5 leading-snug"
    >
      <span className="font-medium text-foreground/80">Need:</span>
      {missing.map((name, index) => {
        const ingredientId = idByName.get(name);
        const comma = index < missing.length - 1 ? "," : "";
        return (
          <span key={name} className="inline-flex items-baseline">
            {ingredientId ? (
              <EntityRefLink
                entity="ingredient"
                id={ingredientId}
                name={name}
                bare
              />
            ) : (
              <span>{name}</span>
            )}
            {comma}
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
  const pct = Math.min(100, Math.max(0, Math.round(recipe.coverage * 100)));

  // The card body is the recipe link; the footer holds "Add to meal" as a
  // sibling so planning doesn't hijack card navigation.
  return (
    <Panel
      tone="default"
      className="flex h-full flex-col gap-2.5 p-3.5 transition-colors hover:bg-well/50"
    >
      <Link
        {...entityDetailLink("recipe", recipe.recipeId)}
        className="flex flex-col gap-2"
      >
        <Row align="start" justify="between" gap="sm">
          <span className="leading-snug font-medium">{recipe.recipeName}</span>
          <Badge
            variant={ready ? "positive" : "secondary"}
            className="shrink-0"
          >
            {ready
              ? "Ready"
              : recipe.missing.length > 0
                ? `Missing ${recipe.missing.length}`
                : "Review recipe"}
          </Badge>
        </Row>
        <div className="space-y-1">
          <div className="flex items-center justify-between text-xs text-muted-foreground tabular-nums">
            <span>
              {recipe.availableIngredients}/{recipe.totalIngredients}{" "}
              ingredients
            </span>
            {recipe.totalIngredients > 0 ? (
              <span className="font-mono text-2xs">{pct}%</span>
            ) : null}
          </div>
          {recipe.totalIngredients > 0 ? (
            <div
              aria-hidden="true"
              className="h-1 w-full overflow-hidden rounded-full bg-well"
            >
              <div
                className={cn(
                  "h-full transition-all",
                  ready ? "bg-positive" : "bg-primary/70",
                )}
                style={{ width: `${pct}%` }}
              />
            </div>
          ) : null}
        </div>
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
          missing={recipe.missing}
          ingredients={recipe.ingredients}
        />
      )}
      <Row justify="end" className="mt-auto pt-1">
        <AddToMeal recipeId={recipe.recipeId} recipeName={recipe.recipeName} />
      </Row>
    </Panel>
  );
}
