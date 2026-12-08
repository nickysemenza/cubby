import { useDelayedActive } from "~/lib/hooks/use-delayed-active";
import { useHydrated } from "~/lib/hooks/use-hydrated";
import { Button } from "~/ui/primitives/button";
import { Spinner } from "~/ui/primitives/spinner";
import { Description } from "~/ui/primitives/description";

import { ErrorDisplay } from "./error-display";

/** Freshness is independent of whether the preceding write was accepted. */
export function QueryRefreshStatus({
  error,
  isRefreshing = false,
  onRetry,
  inline,
}: {
  inline?: "compact" | "expanded";
  error?: unknown;
  isRefreshing?: boolean;
  onRetry?: () => void;
}) {
  // The shell can start a refresh before this streamed section hydrates.
  const hydrated = useHydrated();
  const updating = useDelayedActive(hydrated && isRefreshing);

  if (inline) {
    if (updating)
      return (
        <output className="flex items-center gap-1" title="Updating…">
          <Spinner size="sm" aria-hidden />
          <span className={inline === "compact" ? "sr-only" : undefined}>
            Updating…
          </span>
        </output>
      );
    if (hydrated && error && onRetry)
      return (
        <Button
          variant="link"
          size="xs"
          aria-label="Retry sidebar counts"
          title="Retry sidebar counts"
          onClick={onRetry}
        >
          Retry
        </Button>
      );
    return null;
  }
  if (hydrated && error)
    return (
      <div className="py-2">
        <Description size="xs">
          This view may be out of date. Saved changes are retained.
        </Description>
        <ErrorDisplay error={error} title="updated data" onRetry={onRetry} />
      </div>
    );
  return (
    <output
      className={
        updating ? "block min-h-4 text-xs text-muted-foreground" : "sr-only"
      }
    >
      {updating ? "Updating…" : null}
    </output>
  );
}
