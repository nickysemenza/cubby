import { createFileRoute } from "@tanstack/react-router";

import { redirectMoved } from "~/lib/moved-route";

export const Route = createFileRoute("/_authenticated/suggestions")({
  beforeLoad: ({ location }) => redirectMoved("/work/suggestions", location),
});
