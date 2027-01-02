import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";

import { RecipeImportPage } from "#web/route-page/recipe/ui/pages/recipe-import-page";
import { pageTitle } from "~/lib/page-title";

const searchSchema = z.object({
  // `?from=<cookbookId>` re-opens that cookbook's stored extraction for
  // selective re-import (the "Add from source" path); absent for the normal
  // drag-EPUB flow.
  from: z.string().optional().catch(undefined),
});

export const Route = createFileRoute("/_authenticated/recipes/import")({
  validateSearch: searchSchema,
  component: RecipeImportPage,
  head: () => ({ meta: [{ title: pageTitle("Import recipes") }] }),
});
