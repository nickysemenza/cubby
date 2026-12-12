import { ArrowClockwiseIcon } from "@phosphor-icons/react/dist/csr/ArrowClockwise";
import { useIsFetching, useQueryClient } from "@tanstack/react-query";
import { useSyncExternalStore } from "react";

import { useDelayedActive } from "~/lib/hooks/use-delayed-active";
import { useHydrated } from "~/lib/hooks/use-hydrated";
import { isShellBadgeKey } from "~/lib/read-consistency";

import { Button } from "./button";
import { Spinner } from "./spinner";

export function BackgroundRefreshStatus() {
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
            predicate: (query) =>
              isShellBadgeKey(query.queryKey) && query.state.status === "error",
          })
        }
      >
        <ArrowClockwiseIcon aria-hidden />
      </Button>
    );
  if (!visible) return null;
  return (
    <output
      aria-label="Syncing"
      title="Syncing…"
      className="flex items-center text-muted-foreground"
    >
      <Spinner size="sm" aria-hidden="true" />
    </output>
  );
}
