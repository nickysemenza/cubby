import { noPaymentFoundScope } from "@cubby/schemas/no-payment-found";
import { createFileRoute, lazyRouteComponent } from "@tanstack/react-router";

import { householdLocalDate, shiftPlainDate } from "~/lib/household-date";
import { pageTitle } from "~/lib/page-title";

const noPaymentFoundRouteSearch = noPaymentFoundScope.extend({
  dateFrom: noPaymentFoundScope.shape.dateFrom
    .optional()
    .catch(undefined)
    .transform((value) => value ?? shiftPlainDate(householdLocalDate(), -365)),
  dateTo: noPaymentFoundScope.shape.dateTo
    .optional()
    .catch(undefined)
    .transform((value) => value ?? householdLocalDate()),
});

export const Route = createFileRoute(
  "/_authenticated/purchases/no-payment-found",
)({
  validateSearch: noPaymentFoundRouteSearch,
  component: lazyRouteComponent(
    () => import("~/domains/purchase/ui/no-payment-found-page"),
    "NoPaymentFoundPage",
  ),
  head: () => ({ meta: [{ title: pageTitle("No payment found") }] }),
});
