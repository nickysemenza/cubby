import { createFileRoute } from "@tanstack/react-router";

import { Page } from "~/entity/page/page";
import { EquivalencesReport } from "~/features/ingredient/equivalences-report";
import { recipe } from "~/integrations/tanstack-query/generated/domains/recipe.gen";
import { pageTitle } from "~/lib/page-title";

export const Route = createFileRoute(
  "/_authenticated/ingredients/equivalences",
)({
  loader: ({ context }) => {
    void context.queryClient.prefetchQuery(
      recipe.harvestEquivalences.queryOptions(),
    );
  },
  head: () => ({ meta: [{ title: pageTitle("Equivalences") }] }),
  component: IngredientEquivalencesPage,
});

function IngredientEquivalencesPage() {
  return (
    <Page variant="list" title="Recipe-derived equivalences" layout="full">
      <EquivalencesReport />
    </Page>
  );
}
