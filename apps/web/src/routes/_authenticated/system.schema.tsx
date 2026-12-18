import { createFileRoute } from "@tanstack/react-router";

import { SchemaPage } from "#web/route-page/system/ui/pages/schema-page";
import { schemaSearchSchema } from "~/domains/system/ui/schema-search";
import { pageTitle } from "~/lib/page-title";

export const Route = createFileRoute("/_authenticated/system/schema")({
  validateSearch: schemaSearchSchema,
  component: SchemaPage,
  head: () => ({ meta: [{ title: pageTitle("Schema") }] }),
});
