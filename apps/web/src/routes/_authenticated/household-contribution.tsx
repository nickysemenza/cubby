import { createFileRoute } from "@tanstack/react-router";

import { redirectMoved } from "~/lib/moved-route";

export const Route = createFileRoute("/_authenticated/household-contribution")({
  beforeLoad: ({ location }) =>
    redirectMoved("/finance/contributions", location),
});
