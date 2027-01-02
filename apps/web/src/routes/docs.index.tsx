import { createFileRoute, redirect } from "@tanstack/react-router";

import { DEFAULT_DOC_SLUG } from "~/domains/docs/ui/doc-paths";

export const Route = createFileRoute("/docs/")({
  beforeLoad: () => {
    // oxlint-disable-next-line typescript/only-throw-error -- TanStack Router redirect/notFound control flow
    throw redirect({
      to: "/docs/$section",
      params: { section: DEFAULT_DOC_SLUG },
      replace: true,
    });
  },
});
