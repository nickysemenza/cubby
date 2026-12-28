import { createFileRoute, redirect } from "@tanstack/react-router";

import { RouteErrorComponent } from "#web/route-chrome";

/**
 * A stable address for the project report, which is now the default Project
 * record page view.
 */
export const Route = createFileRoute(
  "/_authenticated/projects/$shortcode_/report",
)({
  loader: ({ params }) => {
    // oxlint-disable-next-line typescript/only-throw-error -- TanStack Router redirect/notFound control flow
    throw redirect({
      href: `/projects/${encodeURIComponent(params.shortcode)}`,
      replace: true,
    });
  },
  errorComponent: RouteErrorComponent,
});
