import { createFileRoute, redirect } from "@tanstack/react-router";

import {
  workQueueHref,
  workQueueSearch,
} from "~/features/work-queue/work-queue-search";

// A splat, not `work-queue.tsx`: TanStack would name that route the same as
// `work/queue` and the generated route tree would declare it twice.
export const Route = createFileRoute("/_authenticated/work-queue/$")({
  validateSearch: workQueueSearch,
  beforeLoad: ({ search, location }) => {
    throw redirect({ href: workQueueHref(search, location), replace: true });
  },
});
