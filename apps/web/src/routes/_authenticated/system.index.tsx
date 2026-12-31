import { createFileRoute, redirect } from "@tanstack/react-router";

// System opens on Background work: goals, shared limits, recent activity and stuck items.
export const Route = createFileRoute("/_authenticated/system/")({
  beforeLoad: () => {
    // oxlint-disable-next-line typescript/only-throw-error -- TanStack Router redirect/notFound control flow
    throw redirect({ to: "/system/background", replace: true });
  },
});
