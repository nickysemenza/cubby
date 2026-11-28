import { createFileRoute } from "@tanstack/react-router";

import { redirectMoved } from "~/lib/moved-route";

/** Finance opens on its first tab, Expenses. */
export const Route = createFileRoute("/_authenticated/finance/")({
  beforeLoad: ({ location }) => redirectMoved("/finance/expenses", location),
});
