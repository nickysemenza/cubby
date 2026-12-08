import { createFileRoute } from "@tanstack/react-router";

import { SchemaPage } from "~/features/system/pages/schema-page";
import { schemaSearchSchema } from "~/features/system/schema-search";
import { pageTitle } from "~/lib/page-title";

export const Route = createFileRoute("/_authenticated/system/schema")({
  validateSearch: schemaSearchSchema,
  component: SchemaPage,
  head: () => ({ meta: [{ title: pageTitle("Schema") }] }),
});
