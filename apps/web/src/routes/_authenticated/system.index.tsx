import { createFileRoute, redirect } from "@tanstack/react-router";

// System opens on Pipelines: active syncs, runs and errors.
export const Route = createFileRoute("/_authenticated/system/")({
  beforeLoad: () => {
    // oxlint-disable-next-line typescript/only-throw-error -- TanStack Router redirect/notFound control flow
    throw redirect({ to: "/system/pipelines", replace: true });
  },
});
