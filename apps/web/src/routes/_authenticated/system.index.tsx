import { createFileRoute, redirect } from "@tanstack/react-router";

// System opens on Pipelines: active syncs, runs and errors.
export const Route = createFileRoute("/_authenticated/system/")({
  beforeLoad: () => {
    throw redirect({ to: "/system/pipelines", replace: true });
  },
});
