import { createFileRoute, stripSearchParams } from "@tanstack/react-router";
import { z } from "zod";

import { NewRecipePage } from "#web/route-page/recipe/ui/pages/new-recipe-page";
import { pageTitle } from "~/lib/page-title";
import { urlStringParam } from "~/lib/search-params";

// Accepts the iOS/Android Web Share Target payload (see manifest.json
// `share_target`): a shared recipe link lands here. Safari puts the URL in
// `text` for some flows and `url` for others, so we accept both; `scrape=1`
// (from the in-app "Import from URL" entry point) auto-runs the scrape.
const searchSchema = z.object({
  url: urlStringParam,
  text: urlStringParam,
  title: urlStringParam,
  scrape: z.coerce.boolean().optional().catch(undefined),
});

const searchDefaults = {
  url: undefined,
  text: undefined,
  title: undefined,
  scrape: undefined,
} as const;

export const Route = createFileRoute("/_authenticated/recipes/new")({
  validateSearch: searchSchema,
  search: { middlewares: [stripSearchParams(searchDefaults)] },
  head: () => ({ meta: [{ title: pageTitle("New recipe") }] }),
  component: NewRecipePage,
});
