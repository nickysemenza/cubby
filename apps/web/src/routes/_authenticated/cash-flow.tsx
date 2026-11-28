import { createFileRoute } from "@tanstack/react-router";

import { redirectMoved } from "~/lib/moved-route";

export const Route = createFileRoute("/_authenticated/cash-flow")({
  beforeLoad: ({ location }) => redirectMoved("/finance/cash-flow", location),
});
