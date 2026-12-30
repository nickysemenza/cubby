import { createFileRoute } from "@tanstack/react-router";

import { FinanceTriagePage } from "#web/route-page/finance/ui/finance-triage";
import { pageTitle } from "~/lib/page-title";

export const Route = createFileRoute("/_authenticated/finance/triage")({
  component: FinanceTriagePage,
  head: () => ({ meta: [{ title: pageTitle("Finance triage") }] }),
});
