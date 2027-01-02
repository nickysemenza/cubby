import { noPaymentFoundScope } from "@cubby/schemas/no-payment-found";
import { createFileRoute, lazyRouteComponent } from "@tanstack/react-router";

import { pageTitle } from "~/lib/page-title";

export const Route = createFileRoute(
  "/_authenticated/purchases/no-payment-found",
)({
  validateSearch: noPaymentFoundScope,
  component: lazyRouteComponent(
    () => import("~/domains/purchase/ui/no-payment-found-page"),
    "NoPaymentFoundPage",
  ),
  head: () => ({ meta: [{ title: pageTitle("No payment found") }] }),
});
