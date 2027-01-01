import type { QueryClient } from "@tanstack/react-query";
import { useLayoutEffect, useState } from "react";

import { notifyShellBadgeActorScope } from "~/lib/shell-badge-snapshot";

import { evictActorOperationQueries } from "./operation-cache";

export function useActorOperationScope(
  queryClient: QueryClient,
  actor: string | null,
) {
  // A mounted observer keeps its last result even after cache removal.
  // Unmount it before eviction, then mount the next account before paint.
  const [bound, setBound] = useState(actor);
  useLayoutEffect(() => {
    if (bound !== actor) {
      if (bound !== null) evictActorOperationQueries(queryClient);
      setBound(actor);
    }
  }, [queryClient, actor, bound]);
  useLayoutEffect(() => {
    notifyShellBadgeActorScope();
  }, [actor]);
  return bound === actor;
}
