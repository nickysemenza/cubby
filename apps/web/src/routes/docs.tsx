import { createFileRoute } from "@tanstack/react-router";

import { DocsLayoutPage } from "#web/route-page/docs/ui/docs-layout";

export const Route = createFileRoute("/docs")({
  component: DocsLayoutPage,
});
