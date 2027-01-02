import { createFileRoute } from "@tanstack/react-router";

import { DocsLayoutPage } from "#web/route-page/docs/ui/docs-layout";
import { pageTitle } from "~/lib/page-title";

export const Route = createFileRoute("/docs")({
  head: () => ({ meta: [{ title: pageTitle("Docs") }] }),
  component: DocsLayoutPage,
});
