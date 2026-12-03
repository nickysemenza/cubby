import {
  createFileRoute,
  stripSearchParams,
  useNavigate,
} from "@tanstack/react-router";

import { entityMetadataQueryOptions } from "~/entity/metadata";
import { Page } from "~/entity/page/page";
import {
  mealSuggestionsSearchDefaults,
  mealSuggestionsSearchSchema,
} from "~/features/meal/meal-search";
import {
  MealSuggestionsPage,
  makeableQueryOptions,
} from "~/features/meal/suggestions-page";
import { pageTitle } from "~/lib/page-title";

export const Route = createFileRoute("/_authenticated/meals/suggestions")({
  validateSearch: mealSuggestionsSearchSchema,
  search: { middlewares: [stripSearchParams(mealSuggestionsSearchDefaults)] },
  loaderDeps: ({ search }) => ({ filter: search.filter }),
  // Each card's Add to meal reads the meal metadata, so it starts beside the
  // recipes instead of after them.
  loader: ({ context, deps }) => {
    void Promise.allSettled([
      context.queryClient.prefetchQuery(
        makeableQueryOptions(deps.filter ?? "all"),
      ),
      context.queryClient.prefetchQuery(entityMetadataQueryOptions("meal")),
    ]);
  },
  component: MealsSuggestionsRoute,
  head: () => ({ meta: [{ title: pageTitle("What can I make?") }] }),
});

function MealsSuggestionsRoute() {
  const { filter } = Route.useSearch();
  const navigate = useNavigate();

  return (
    <Page variant="list" title="What can I make?" layout="full">
      <MealSuggestionsPage
        filter={filter ?? "all"}
        onFilterChange={(nextFilter) =>
          void navigate({
            to: "/meals/suggestions",
            search: {
              filter: nextFilter === "all" ? undefined : nextFilter,
            },
            replace: true,
          })
        }
      />
    </Page>
  );
}
