import { createFileRoute, redirect } from "@tanstack/react-router";

export const Route = createFileRoute("/_authenticated/system/fetches")({
  beforeLoad: () => {
    throw redirect({
      to: "/system/infra",
      search: { view: "fetches" },
      replace: true,
    });
  },
});
