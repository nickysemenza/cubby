import { createFileRoute } from "@tanstack/react-router";

import { redirectMoved } from "~/lib/moved-route";

export const Route = createFileRoute("/_authenticated/pantry-view")({
  beforeLoad: ({ location }) =>
    redirectMoved("/inventory/pantry-view", location),
});
