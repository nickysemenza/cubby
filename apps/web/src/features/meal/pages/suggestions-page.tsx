import { getRouteApi, useNavigate } from "@tanstack/react-router";

import { Page } from "~/entity/page/page";
import { MealSuggestionsPage } from "~/features/meal/suggestions-page";

const route = getRouteApi("/_authenticated/meals/suggestions");

export function MealsSuggestionsRoutePage() {
  const { filter } = route.useSearch();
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
