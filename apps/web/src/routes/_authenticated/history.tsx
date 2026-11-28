import { createFileRoute } from "@tanstack/react-router";

import { redirectMoved } from "~/lib/moved-route";

export const Route = createFileRoute("/_authenticated/history")({
  beforeLoad: ({ location }) => redirectMoved("/work/history", location),
});
