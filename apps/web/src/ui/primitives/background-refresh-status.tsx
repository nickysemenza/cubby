import { useIsFetching, useQueryClient } from "@tanstack/react-query";
import { useSyncExternalStore, type ReactNode } from "react";

import { isShellBadgeKey } from "~/lib/read-consistency";
import { useDelayedActive } from "~/lib/hooks/use-delayed-active";
import { Spinner } from "~/ui/primitives/spinner";

import { QueryRefreshStatus } from "./query-refresh-status";

/** Reserved sidebar space for refresh feedback. */
export function ShellStatusSlot({ children }: { children: ReactNode }) {
  return (
    <div className="flex h-6 shrink-0 items-center justify-center px-2 text-xs text-muted-foreground">
      {children}
    </div>
  );
}

export function BackgroundRefreshStatus({
  compact = false,
}: {
  compact?: boolean;
}) {
  const client = useQueryClient();
  const cache = client.getQueryCache();
  const failed = useSyncExternalStore(
    (notify) => cache.subscribe(notify),
    () =>
      cache.findAll({
        type: "active",
        predicate: (query) =>
          isShellBadgeKey(query.queryKey) && query.state.status === "error",
      })[0],
    () => undefined,
  );
  const updating =
    useIsFetching({
      predicate: (query) =>
        isShellBadgeKey(query.queryKey) && query.state.data !== undefined,
    }) > 0;
  const fetching = useIsFetching({
    predicate: (query) =>
      query.state.data !== undefined && Boolean(query.meta?.cacheTags?.length),
  });
  const visible = useDelayedActive(fetching > 0);
  if (updating || failed)
    return (
      <QueryRefreshStatus
        inline={compact ? "compact" : "expanded"}
        isRefreshing={updating}
        error={failed?.state.error}
        onRetry={() =>
          void client.refetchQueries({
            type: "active",
            predicate: (query) =>
              isShellBadgeKey(query.queryKey) && query.state.status === "error",
          })
        }
      />
    );
  if (!visible) return null;
  return (
    <output
      aria-label="Syncing"
      className="flex items-center gap-1.5 text-xs text-muted-foreground"
    >
      <Spinner size="sm" aria-hidden="true" />
      {!compact && <span>Syncing…</span>}
    </output>
  );
}
