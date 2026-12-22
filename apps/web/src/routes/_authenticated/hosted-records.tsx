import { useQueryClient } from "@tanstack/react-query";
import { createFileRoute, redirect, useRouter } from "@tanstack/react-router";
import { useEffect } from "react";

import { preloadHostedRecords } from "~/lib/native-workspace";

/** Where the Apple app starts a hosted Products page: no records, so the server
 * renders next to nothing and an unused spare costs no reads. Native then opens
 * a page in it with `cubby-workspace-open`. */
export const Route = createFileRoute("/_authenticated/hosted-records")({
  beforeLoad: ({ search }) => {
    // oxlint-disable-next-line typescript/only-throw-error -- TanStack Router redirect/notFound control flow
    if (search.nativeWorkspace !== "records") throw redirect({ to: "/" });
  },
  component: HostedRecordsStart,
});

function HostedRecordsStart() {
  const router = useRouter();
  const queryClient = useQueryClient();
  useEffect(
    () => preloadHostedRecords(router, queryClient),
    [router, queryClient],
  );
  return null;
}
