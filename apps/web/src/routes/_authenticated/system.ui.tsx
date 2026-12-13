import { createFileRoute } from "@tanstack/react-router";

import { Page } from "~/entity/page/page";
import { KitchenSink } from "~/features/system/pages/kitchen-sink";
import { pageTitle } from "~/lib/page-title";

export const Route = createFileRoute("/_authenticated/system/ui")({
  component: KitchenSinkRoute,
  head: () => ({ meta: [{ title: pageTitle("Kitchen Sink") }] }),
});

function KitchenSinkRoute() {
  return (
    <Page
      variant="list"
      title="Kitchen Sink"
      layout="full"
      bodyGutter="standard"
    >
      <KitchenSink />
    </Page>
  );
}
