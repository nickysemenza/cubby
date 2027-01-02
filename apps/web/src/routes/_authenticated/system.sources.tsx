import { mailCoverageView } from "@cubby/schemas/mail-coverage";
import { createFileRoute, redirect } from "@tanstack/react-router";
import { z } from "zod";

import { redirectSearchFromSources } from "~/domains/system/ui/background/background-search";

const legacySourcesSearch = z.object({
  view: z
    .enum(["overview", "mail", "reconciliation", "history"])
    .optional()
    .catch(undefined),
  source: z.string().max(100).optional().catch(undefined),
  vendor: z.string().optional(),
  mailbox: z.string().optional(),
  account: z.string().optional(),
  mailView: mailCoverageView.optional().catch(undefined),
  historySource: z.string().max(100).optional().catch(undefined),
});

export const Route = createFileRoute("/_authenticated/system/sources")({
  validateSearch: legacySourcesSearch,
  beforeLoad: ({ search }) => {
    const targetSearch = redirectSearchFromSources(search);
    if (targetSearch) {
      // oxlint-disable-next-line typescript/only-throw-error -- TanStack Router redirect/notFound control flow
      throw redirect({
        to: "/system/background",
        search: targetSearch,
        replace: true,
      });
    }
    // oxlint-disable-next-line typescript/only-throw-error -- TanStack Router redirect/notFound control flow
    throw redirect({
      to: "/work",
      replace: true,
    });
  },
});
