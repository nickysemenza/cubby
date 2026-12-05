import { createFileRoute } from "@tanstack/react-router";

import { Page } from "~/entity/page/page";
import { EntityIntegrityTab } from "~/entity/platform/entity-integrity-tab";
import { pageTitle } from "~/lib/page-title";

export const Route = createFileRoute("/_authenticated/system/quality")({
  component: QualityRoute,
  head: () => ({ meta: [{ title: pageTitle("Data quality") }] }),
});

function QualityRoute() {
  return (
    <Page
      variant="list"
      title="Data quality"
      layout="full"
      bodyGutter="standard"
    >
      <EntityIntegrityTab />
    </Page>
  );
}
