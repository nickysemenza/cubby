import { createFileRoute, stripSearchParams } from "@tanstack/react-router";

import { NativeAuthPage } from "#web/route-page/auth/ui/pages/native-auth-page";
import { nativeAuthDefaults, nativeAuthSearch } from "~/lib/native-auth";
import { pageTitle } from "~/lib/page-title";

export const Route = createFileRoute("/auth/native")({
  validateSearch: nativeAuthSearch,
  search: { middlewares: [stripSearchParams(nativeAuthDefaults)] },
  head: () => ({ meta: [{ title: pageTitle("Sign in to the app") }] }),
  component: NativeAuthPage,
});
