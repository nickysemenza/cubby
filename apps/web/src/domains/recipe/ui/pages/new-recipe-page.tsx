import { getRouteApi } from "@tanstack/react-router";

import NewRecipe from "~/domains/recipe/ui/new-recipe";
import { Page } from "~/entity/page/page";

const route = getRouteApi("/_authenticated/recipes/new");

// Pull the first http(s) URL out of a shared blob of text (Safari often shares
// "Recipe Name https://…" as one `text` field).
function extractUrl(...candidates: (string | undefined)[]): string | undefined {
  for (const candidate of candidates) {
    if (!candidate) continue;
    const match = candidate.match(/https?:\/\/\S+/);
    if (match) return match[0];
  }
  return undefined;
}

export function NewRecipePage() {
  const { url, text, title, scrape } = route.useSearch();
  const sharedUrl = extractUrl(url, text);

  return (
    <Page variant="list" title="New recipe">
      <NewRecipe
        initialUrl={sharedUrl}
        initialName={title?.trim() || undefined}
        // A shared URL implies "scrape it now"; the in-app entry point passes
        // scrape=1 to open the panel even without a prefilled URL.
        autoScrape={Boolean(sharedUrl) || scrape === true}
      />
    </Page>
  );
}
