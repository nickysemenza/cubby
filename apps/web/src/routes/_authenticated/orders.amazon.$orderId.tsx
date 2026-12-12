import { createFileRoute } from "@tanstack/react-router";

import { Page } from "~/entity/page/page";
import { CapturedOrder } from "~/features/activity/captured-order";
import { pageTitle } from "~/lib/page-title";
export const Route = createFileRoute("/_authenticated/orders/amazon/$orderId")({
  component: OrderRoute,
  head: () => ({ meta: [{ title: pageTitle("Order details") }] }),
});
function OrderRoute() {
  const { orderId } = Route.useParams();
  return (
    <Page variant="list" title="Order details">
      <CapturedOrder orderId={orderId} />
    </Page>
  );
}
