import { createFileRoute, redirect } from "@tanstack/react-router";

import { RouteErrorComponent } from "#web/route-chrome";

/**
 * A stable address for the project report. It names the lens outright, so it
 * opens the report even for a member whose last choice was Full Record.
 */
export const Route = createFileRoute(
  "/_authenticated/projects/$shortcode_/report",
)({
  loader: ({ params }) => {
    // oxlint-disable-next-line typescript/only-throw-error -- TanStack Router redirect/notFound control flow
    throw redirect({
      href: `/projects/${encodeURIComponent(params.shortcode)}?lens=summary`,
      replace: true,
    });
  },
  errorComponent: RouteErrorComponent,
});
