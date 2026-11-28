import { createFileRoute } from "@tanstack/react-router";

import { redirectMoved } from "~/lib/moved-route";

export const Route = createFileRoute("/_authenticated/garden-workbench")({
  beforeLoad: ({ location }) => redirectMoved("/garden", location),
});
