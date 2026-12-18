import { createFileRoute } from "@tanstack/react-router";

import { USDAUPCLookupPage } from "#web/route-page/usda-food/ui/pages/usda-list-pages";
import { pageTitle } from "~/lib/page-title";

export const Route = createFileRoute("/_authenticated/usda/upc/$code")({
  head: ({ params }) => ({
    meta: [{ title: pageTitle(`USDA UPC ${params.code}`) }],
  }),
  component: USDAUPCLookupPage,
});
