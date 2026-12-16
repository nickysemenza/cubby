import { createFileRoute, redirect } from "@tanstack/react-router";

import { DEFAULT_DOC_SLUG } from "~/domains/docs/ui/doc-paths";

export const Route = createFileRoute("/docs/")({
  beforeLoad: () => {
    throw redirect({
      to: "/docs/$section",
      params: { section: DEFAULT_DOC_SLUG },
    });
  },
});
