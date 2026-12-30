import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";

import { ColorTreePage } from "#web/route-page/color/ui/color-tree-page";
import { familyChoice } from "~/domains/color/ui/color-tree-model";
import { pageTitle } from "~/lib/page-title";

export const Route = createFileRoute("/_authenticated/categories/colors")({
  validateSearch: z.object({
    family: familyChoice.optional().catch(undefined),
  }),
  component: ColorTreePage,
  head: () => ({ meta: [{ title: pageTitle("Colors") }] }),
});
