import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";

import { entityMetadataQueryOptions } from "~/entity/metadata";
import { Page } from "~/entity/page/page";
import { EnrichmentWorkbench } from "~/features/ingredient/enrichment-workbench";
import {
  enrichmentWorkbenchQueryInput,
  equivalenceDraftFromSearch,
} from "~/features/ingredient/equivalence-workbench-link";
import { ingredient } from "~/integrations/tanstack-query/generated/domains/ingredient.gen";
import { pageTitle } from "~/lib/page-title";

// `focus` is an ingredient id to scroll to + auto-expand on load — set by the
// Problems page's "Fix in workbench" links so a click lands on the exact row.
// `recipe` scopes the worklist to one recipe's sub-recipe tree — set by the
// recipe detail "N block totals" popover's "Open all in workbench" link.
const workbenchSearch = z.object({
  focus: z.string().optional(),
  recipe: z.string().optional(),
  equivalenceFromUnit: z.string().optional(),
  equivalenceToUnit: z.string().optional(),
  equivalenceToValue: z.coerce.number().positive().optional(),
});

export const Route = createFileRoute("/_authenticated/ingredients/workbench")({
  component: IngredientWorkbenchPage,
  validateSearch: workbenchSearch,
  loaderDeps: ({ search }) => search,
  // The worklist's table reads ingredient metadata after the worklist
  // resolves; start both so the server render does not wait on them in turn.
  loader: ({ context, deps }) => {
    void Promise.allSettled([
      context.queryClient.prefetchQuery(
        ingredient.enrichmentWorkbench.queryOptions(
          enrichmentWorkbenchQueryInput({
            focus: deps.focus,
            recipeId: deps.recipe,
            initialConversion: equivalenceDraftFromSearch(deps),
          }),
        ),
      ),
      context.queryClient.prefetchQuery(
        entityMetadataQueryOptions("ingredient"),
      ),
    ]);
  },
  head: () => ({ meta: [{ title: pageTitle("Ingredient workbench") }] }),
});

function IngredientWorkbenchPage() {
  const search = Route.useSearch();
  return (
    <Page variant="list" title="Ingredient Workbench" layout="full">
      <EnrichmentWorkbench
        focus={search.focus}
        recipeId={search.recipe}
        initialConversion={equivalenceDraftFromSearch(search)}
      />
    </Page>
  );
}
