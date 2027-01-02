import { cn } from "cn";
import { RefreshIcon } from "~/ui/icons/refresh.gen";
import { useIsFetching, useQueryClient } from "@tanstack/react-query";
import { useSyncExternalStore } from "react";

import { useDelayedActive } from "~/lib/hooks/use-delayed-active";
import { useHydrated } from "~/lib/hooks/use-hydrated";
import { isShellBadgeKey } from "~/lib/shell-badge-snapshot";

import { Button } from "./button";
import { Description } from "./description";
import { InlineLoadFailure } from "./error-display";
import { LazyPopover } from "./popover";
import { Spinner } from "./spinner";

const isErroredShellBadgeQuery = (query: {
  queryKey: readonly unknown[];
  state: { status: string };
}) => isShellBadgeKey(query.queryKey) && query.state.status === "error";

export function BackgroundRefreshStatus() {
  const client = useQueryClient();
  const cache = client.getQueryCache();
  const failed = useSyncExternalStore(
    (notify) => cache.subscribe(notify),
    () =>
      cache.findAll({
        type: "active",
        predicate: isErroredShellBadgeQuery,
      })[0],
    () => undefined,
  );
  const hydrated = useHydrated();
  const fetching = useIsFetching({
    predicate: (query) =>
      query.state.data !== undefined &&
      (isShellBadgeKey(query.queryKey) || Boolean(query.meta?.cacheTags?.length)),
  });
  const visible = useDelayedActive(hydrated && fetching > 0);
  if (hydrated && failed)
    return (
      <Button
        variant="link"
        size="xs"
        className="size-6 p-0"
        aria-label="Retry sidebar counts"
        title="Retry sidebar counts"
        onClick={() =>
          void client.refetchQueries({
            type: "active",
            predicate: isErroredShellBadgeQuery,
          })
        }
      >
        <RefreshIcon aria-hidden />
      </Button>
    );
  if (!visible) return null;
  return (
    <output
      aria-label="Syncing"
      title="Syncing…"
      className="flex items-center gap-1 text-muted-foreground"
    >
      <Spinner size="sm" aria-hidden="true" className="motion-reduce:hidden" />
      <span className="hidden motion-reduce:inline text-2xs text-muted-foreground">
        Syncing…
      </span>
    </output>
  );
}

/** The shell announces progress. Keep a failed reread below the retained record. */
export function QueryRefreshStatus({
  error,
  onRetry,
  retained,
}: {
  error?: unknown;
  onRetry?: () => void;
  retained?: "page" | "pane";
}) {
  const hydrated = useHydrated();
  if (!hydrated || !error) return null;
  if (retained && onRetry)
    return (
      <div
        className={cn(
          "sticky z-10 flex items-center gap-2 border-t border-border bg-card px-3 py-1 text-xs",
          retained === "page"
            ? "bottom-[var(--app-chrome-bottom,0px)]"
            : "bottom-0",
        )}
      >
        <span role="status" className="min-w-0 flex-1 text-warning-ink">
          This view may be out of date.
        </span>
        <LazyPopover
          align="end"
          side="top"
          trigger={
            <Button size="sm" variant="link">
              Details
            </Button>
          }
          content={<InlineLoadFailure error={error} title="updated data" />}
        />
        <Button size="sm" variant="outline" onClick={onRetry}>
          Retry
        </Button>
      </div>
    );
  return (
    <div className="py-2">
      <Description size="xs">
        This view may be out of date. Saved changes are retained.
      </Description>
      <InlineLoadFailure error={error} title="updated data" onRetry={onRetry} />
    </div>
  );
}
