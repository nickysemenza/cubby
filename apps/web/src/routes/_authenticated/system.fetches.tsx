import { createFileRoute, redirect } from "@tanstack/react-router";

export const Route = createFileRoute("/_authenticated/system/fetches")({
  beforeLoad: () => {
    // oxlint-disable-next-line typescript/only-throw-error -- TanStack Router redirect/notFound control flow
    throw redirect({
      to: "/system/infra",
      search: { view: "fetches" },
      replace: true,
    });
  },
});
