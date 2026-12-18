import { createFileRoute } from "@tanstack/react-router";

import { SettingsHouseholdPage } from "#web/route-page/account/ui/settings-page";
import { pageTitle } from "~/lib/page-title";

export const Route = createFileRoute("/_authenticated/settings_/household")({
  component: SettingsHouseholdPage,
  head: () => ({ meta: [{ title: pageTitle("Household") }] }),
});
