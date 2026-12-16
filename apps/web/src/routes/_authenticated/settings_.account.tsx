import { createFileRoute } from "@tanstack/react-router";

import { SettingsPage } from "~/domains/account/ui/settings-page";
import { pageTitle } from "~/lib/page-title";

export const Route = createFileRoute("/_authenticated/settings_/account")({
  component: () => <SettingsPage section="account" />,
  head: () => ({ meta: [{ title: pageTitle("Account") }] }),
});
