import { createFileRoute } from "@tanstack/react-router";

import { redirectMoved } from "~/lib/moved-route";

export const Route = createFileRoute("/_authenticated/background-work")({
  beforeLoad: ({ location }) => redirectMoved("/work/background", location),
});
