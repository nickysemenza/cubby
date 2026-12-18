import { getRouteApi } from "@tanstack/react-router";

import { CookbookImport } from "~/domains/recipe/ui/cookbook-import";
import { Page } from "~/entity/page/page";

const route = getRouteApi("/_authenticated/recipes/import");

export function RecipeImportPage() {
  const { from } = route.useSearch();

  return (
    <Page variant="list" title="Import recipes">
      <CookbookImport loadCookbookId={from} />
    </Page>
  );
}
