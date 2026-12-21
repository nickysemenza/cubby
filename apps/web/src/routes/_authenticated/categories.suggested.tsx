import { vendorShortcode } from "@cubby/schemas/identifiers";
import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";

import { SuggestedCategoriesPage } from "#web/route-page/finance/ui/suggested-categories";
import { pageTitle } from "~/lib/page-title";

export const Route = createFileRoute("/_authenticated/categories/suggested")({
  validateSearch: z.object({
    /** The open seller; `none` opens the expenses without one. */
    seller: vendorShortcode.or(z.literal("none")).optional().catch(undefined),
  }),
  component: SuggestedCategoriesPage,
  head: () => ({ meta: [{ title: pageTitle("Suggested categories") }] }),
});
