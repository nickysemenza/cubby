import { recipeShortcode } from "@cubby/schemas/identifiers";
import { getRouteApi } from "@tanstack/react-router";
import { lazy, Suspense, useMemo } from "react";

import { CookbookSelect } from "~/domains/recipe/ui/cookbook-select";
import { Page } from "~/entity/page/page";
import type { GraphFilters } from "~/ui/data-ink/dependency-graph-model";
import { Description } from "~/ui/primitives/description";
import { LoadingLine } from "~/ui/primitives/loading-line";
import { Stack } from "~/ui/surfaces/stack";

const route = getRouteApi("/_authenticated/recipes/graph");

const RecipeDependencyGraph = lazy(() =>
  import("~/entity/graphs/recipe-dependency-graph").then((module) => ({
    default: module.RecipeDependencyGraph,
  })),
);

export function RecipeGraphPage() {
  const search = route.useSearch();
  const navigate = route.useNavigate();
  const filters = useMemo<GraphFilters>(
    () => ({
      focus: search.focus,
      workKind: "all",
      direction: search.direction ?? "all",
      grouped: search.grouped ?? true,
      location: undefined,
      groupByLocation: false,
      hideCompleted: search.completed ?? true,
      hideUnconnected: search.hide ?? true,
      reduceEdges: search.reduce ?? false,
    }),
    [
      search.focus,
      search.direction,
      search.grouped,
      search.completed,
      search.hide,
      search.reduce,
    ],
  );
  return (
    <Page
      variant="list"
      title="Recipe graph"
      layout="full"
      bodyGutter="standard"
    >
      <Stack gap="md">
        <Description>
          Each arrow means “uses”: it points from a recipe to the sub-recipe it
          uses as an ingredient. Click a record to open it.
        </Description>
        <CookbookSelect
          value={search.cookbookId}
          onChange={(cookbookId) => {
            void navigate({
              search: (previous) => ({
                ...previous,
                cookbookId,
                focus: undefined,
              }),
            });
          }}
        />
        <Suspense fallback={<LoadingLine label="Loading graph…" />}>
          <RecipeDependencyGraph
            search={search.q ?? ""}
            onSearch={(q) =>
              void navigate({
                replace: true,
                search: (previous) => ({ ...previous, q: q || undefined }),
              })
            }
            cookbookId={search.cookbookId}
            filters={filters}
            onChange={(patch) => {
              const next = { ...filters, ...patch };
              void navigate({
                search: (previous) => ({
                  ...previous,
                  focus: recipeShortcode.optional().parse(next.focus),
                  direction: next.direction,
                  grouped: next.grouped,
                  hide: next.hideUnconnected,
                  reduce: next.reduceEdges,
                }),
              });
            }}
          />
        </Suspense>
      </Stack>
    </Page>
  );
}
