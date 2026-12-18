import { createFileRoute } from "@tanstack/react-router";

import { DocsLayout } from "#web/route-page/docs/ui/docs-layout";
import { Page } from "~/entity/page/page";

export const Route = createFileRoute("/docs")({
  component: DocsLayoutRoute,
});

function DocsLayoutRoute() {
  return (
    <Page variant="list" title="Documentation">
      <DocsLayout />
    </Page>
  );
}
