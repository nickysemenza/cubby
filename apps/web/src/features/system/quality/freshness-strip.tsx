import type { QualityOverview } from "@cubby/schemas/observability";
import { ArrowClockwiseIcon } from "@phosphor-icons/react/dist/csr/ArrowClockwise";

import { formatCompactRelative, formatInstant } from "~/lib/date-format";
import { useDisplayNow } from "~/ui/hooks/use-display-now";
import { Button } from "~/ui/primitives/button";
import { StatusText } from "~/ui/text/status-text";

/**
 * How old the shown snapshot is, whether it is the retained night cache, and
 * a manual refresh that stays off while quiet hours let the database sleep.
 */
export function FreshnessStrip({
  meta,
  refreshing,
  onRefresh,
}: {
  meta: QualityOverview["meta"];
  refreshing: boolean;
  onRefresh: () => void;
}) {
  const now = useDisplayNow();
  const until = meta.quietHoursUntil
    ? `${formatInstant(meta.quietHoursUntil, "clock")} PT`
    : null;
  return (
    <div
      data-quality-freshness=""
      className="flex min-h-7 flex-wrap items-center gap-x-3 gap-y-1 border-b border-border pb-1.5 text-sm"
    >
      <span className="text-muted-foreground">
        {meta.computedAt ? (
          <span title={formatInstant(meta.computedAt, "dateShortTime")}>
            Snapshot{" "}
            <span className="font-mono text-foreground tabular-nums">
              {now === undefined
                ? formatInstant(meta.computedAt, "clock")
                : formatCompactRelative(meta.computedAt, now)}
            </span>
          </span>
        ) : (
          "No snapshot yet"
        )}
      </span>
      {meta.nightMode ? (
        <StatusText tone="muted">
          Night cache · Neon sleeping{until ? ` until ${until}` : ""}
        </StatusText>
      ) : meta.fromCache ? (
        <StatusText tone="muted">Cached</StatusText>
      ) : null}
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="ml-auto"
        disabled={meta.quietHoursActive || refreshing}
        title={
          meta.quietHoursActive
            ? `Quiet hours${until ? ` until ${until}` : ""}: the database stays asleep`
            : undefined
        }
        onClick={onRefresh}
      >
        <ArrowClockwiseIcon aria-hidden className="size-3.5" />
        {refreshing ? "Refreshing…" : "Refresh"}
      </Button>
    </div>
  );
}
