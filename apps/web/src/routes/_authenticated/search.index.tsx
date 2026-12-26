import { searchTypeSchema } from "@cubby/schemas/search-types";
import { createFileRoute, stripSearchParams } from "@tanstack/react-router";
import { z } from "zod";

import { SearchRoutePage } from "#web/route-page/search/ui/pages/search-route-page";
import { pageTitle } from "~/lib/page-title";
import { urlStringParam } from "~/lib/search-params";

const searchSchema = z.object({
  q: urlStringParam,
  type: searchTypeSchema.optional().catch(undefined),
  /** Shortcode of the result to land on, folded siblings included. */
  selected: urlStringParam,
});

const searchDefaults = {
  q: undefined,
  type: undefined,
  selected: undefined,
} as const;

export const Route = createFileRoute("/_authenticated/search/")({
  validateSearch: searchSchema,
  search: { middlewares: [stripSearchParams(searchDefaults)] },
  component: SearchRoutePage,
  head: () => ({ meta: [{ title: pageTitle("Search") }] }),
});
