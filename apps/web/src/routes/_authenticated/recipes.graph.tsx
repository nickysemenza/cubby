import { cookbookShortcode, recipeShortcode } from "@cubby/schemas/identifiers";
import { createFileRoute } from "@tanstack/react-router";
import { lazy, Suspense, useMemo } from "react";
import { z } from "zod";

import { Page } from "~/entity/page/page";
import { CookbookSelect } from "~/features/recipe/cookbook-select";
import { pageTitle } from "~/lib/page-title";
import type { GraphFilters } from "~/ui/data-ink/dependency-graph-model";
import { Description } from "~/ui/primitives/description";
import { Stack } from "~/ui/surfaces/stack";

const RecipeDependencyGraph = lazy(() =>
  import("~/entity/graphs/recipe-dependency-graph").then((module) => ({
    default: module.RecipeDependencyGraph,
  })),
);

const searchSchema = z.object({
  // Branded at the route boundary so garbage ?cookbookId= values are rejected here.
  cookbookId: cookbookShortcode.optional().catch(undefined),
  hide: z.boolean().optional().catch(true),
  focus: recipeShortcode.optional().catch(undefined),
  direction: z
    .enum(["all", "upstream", "downstream"])
    .optional()
    .catch(undefined),
  grouped: z.boolean().optional().catch(undefined),
  completed: z.boolean().optional().catch(undefined),
  q: z.string().optional().catch(undefined),
  reduce: z.boolean().optional().catch(undefined),
});

export const Route = createFileRoute("/_authenticated/recipes/graph")({
  validateSearch: searchSchema,
  component: RecipeGraphRoute,
  head: () => ({ meta: [{ title: pageTitle("Recipe graph") }] }),
});

function RecipeGraphRoute() {
  const search = Route.useSearch();
  const navigate = Route.useNavigate();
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
        <Suspense fallback={<p>Loading graph…</p>}>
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
