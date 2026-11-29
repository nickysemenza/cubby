import { createFileRoute } from "@tanstack/react-router";

import { withQueueView } from "~/features/work-queue/work-queue-search";
import { redirectMoved } from "~/lib/moved-route";

export const Route = createFileRoute("/_authenticated/work/missing-facts")({
  beforeLoad: ({ location }) =>
    redirectMoved("/work/queue", withQueueView(location, "research")),
});
