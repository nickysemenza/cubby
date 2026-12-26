import { createFileRoute } from "@tanstack/react-router";

import { RecordsPage } from "#web/route-page/shell/ui/pages/records-page";
import { pageTitle } from "~/lib/page-title";

export const Route = createFileRoute("/_authenticated/records")({
  component: RecordsPage,
  head: () => ({ meta: [{ title: pageTitle("Records") }] }),
});
