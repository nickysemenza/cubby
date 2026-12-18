import { createFileRoute } from "@tanstack/react-router";

import { USDANDBLookupPage } from "#web/route-page/usda-food/ui/pages/usda-list-pages";
import { pageTitle } from "~/lib/page-title";

export const Route = createFileRoute("/_authenticated/usda/ndb/$code")({
  head: ({ params }) => ({
    meta: [{ title: pageTitle(`USDA NDB ${params.code}`) }],
  }),
  component: USDANDBLookupPage,
});
