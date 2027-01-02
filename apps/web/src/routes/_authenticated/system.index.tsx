import { createFileRoute, redirect } from "@tanstack/react-router";

// Legacy `/system` links open Work now that the overview lives there.
export const Route = createFileRoute("/_authenticated/system/")({
  beforeLoad: () => {
    // oxlint-disable-next-line typescript/only-throw-error -- TanStack Router redirect/notFound control flow
    throw redirect({ to: "/work", replace: true });
  },
});
