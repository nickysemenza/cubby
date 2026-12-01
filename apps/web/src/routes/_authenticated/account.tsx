import { createFileRoute, redirect } from "@tanstack/react-router";

// Account is the leading group of Settings; old links land on its profile.
export const Route = createFileRoute("/_authenticated/account")({
  beforeLoad: () => {
    throw redirect({ to: "/settings", hash: "profile", replace: true });
  },
});
