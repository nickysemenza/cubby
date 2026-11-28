import { createFileRoute, redirect } from "@tanstack/react-router";

import {
  workQueueHref,
  workQueueSearch,
} from "~/features/work-queue/work-queue-search";

export const Route = createFileRoute("/_authenticated/work-queue")({
  validateSearch: workQueueSearch,
  beforeLoad: ({ search, location }) => {
    throw redirect({ href: workQueueHref(search, location), replace: true });
  },
});
