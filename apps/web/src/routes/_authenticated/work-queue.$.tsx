import { createFileRoute } from "@tanstack/react-router";

import { redirectMoved } from "~/lib/moved-route";

// A splat, not `work-queue.tsx`: TanStack would name that route the same as
// `work/queue` and the generated route tree would declare it twice.
export const Route = createFileRoute("/_authenticated/work-queue/$")({
  beforeLoad: ({ location }) => redirectMoved("/work/queue", location),
});
