import { createFileRoute, redirect } from "@tanstack/react-router";

// Legacy `/meals/shopping-list` links open Meals now that per-meal stock lives there.
export const Route = createFileRoute("/_authenticated/meals/shopping-list")({
  beforeLoad: () => {
    // oxlint-disable-next-line typescript/only-throw-error -- TanStack Router redirect/notFound control flow
    throw redirect({ to: "/meals", replace: true });
  },
});
