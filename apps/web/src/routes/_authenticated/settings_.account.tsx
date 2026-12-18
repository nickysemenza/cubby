import { createFileRoute } from "@tanstack/react-router";

import { SettingsAccountPage } from "#web/route-page/account/ui/settings-page";
import { pageTitle } from "~/lib/page-title";

export const Route = createFileRoute("/_authenticated/settings_/account")({
  component: SettingsAccountPage,
  head: () => ({ meta: [{ title: pageTitle("Account") }] }),
});
