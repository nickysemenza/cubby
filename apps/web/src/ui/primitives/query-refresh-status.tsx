import { cn } from "cn";

import { useHydrated } from "~/lib/hooks/use-hydrated";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";

import { ErrorDisplay } from "./error-display";
import { LazyPopover } from "./popover";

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
          content={<ErrorDisplay error={error} title="updated data" />}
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
      <ErrorDisplay error={error} title="updated data" onRetry={onRetry} />
    </div>
  );
}
