import type { QualityOverview } from "@cubby/schemas/observability";
import { useId } from "react";

import { formatCompactRelative, formatInstant } from "~/lib/date-format";
import { useDisplayNow } from "~/ui/hooks/use-display-now";
import { Button } from "~/ui/primitives/button";
import { Facts } from "~/ui/records/facts";
import { StateBadge } from "~/ui/records/state-badge";

/** The snapshot facts Sources and Quality share: both read through the night cache. */
type SnapshotMeta = Pick<
  QualityOverview["meta"],
  | "computedAt"
  | "fromCache"
  | "nightMode"
  | "quietHoursActive"
  | "quietHoursUntil"
>;

/** Quiet hours end at a fixed Pacific hour; the server names the instant. */
export function wakeTime(meta: Pick<SnapshotMeta, "quietHoursUntil">) {
  return meta.quietHoursUntil
    ? `${formatInstant(meta.quietHoursUntil, "clock")} PT`
    : "morning";
}

function snapshotText(meta: SnapshotMeta, now: number | undefined) {
  if (meta.nightMode)
    return `Night cache · Neon sleeping until ${wakeTime(meta)}`;
  if (!meta.computedAt) return "No snapshot yet";
  return now === undefined
    ? `Snapshot ${formatInstant(meta.computedAt, "clock")}`
    : `Snapshot ${formatCompactRelative(meta.computedAt, now)}`;
}

/**
 * When the numbers were read, whether Neon may wake for new ones, and the
 * manual refresh that stays off while quiet hours let the database sleep.
 */
export function FreshnessStrip({
  meta,
  refreshing,
  onRefresh,
}: {
  meta: SnapshotMeta;
  refreshing: boolean;
  onRefresh: () => void;
}) {
  const now = useDisplayNow();
  const hintId = useId();
  const quiet = meta.quietHoursActive;
  return (
    <div
      data-snapshot-freshness=""
      className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b border-hairline pb-2"
    >
      <Facts
        layout="inline"
        facts={[
          {
            label: "Snapshot",
            labelHidden: true,
            value: snapshotText(meta, now),
            title: meta.computedAt
              ? formatInstant(meta.computedAt, "timestampExact")
              : undefined,
            className: "font-mono tabular-nums",
          },
          {
            label: "Quiet hours",
            value: quiet ? (
              <StateBadge
                option={{ label: "Quiet hours", stage: "waiting" }}
                phase="active"
                reason={`until ${wakeTime(meta)}`}
              />
            ) : (
              <StateBadge
                option={{ label: "Live reads", stage: "done" }}
                phase="finished"
              />
            ),
          },
          {
            label: "Source",
            value: meta.fromCache ? "Retained snapshot" : "Fresh read",
          },
        ]}
      />
      <div className="flex items-center gap-2 text-xs">
        {quiet ? (
          <span id={hintId} className="text-muted-foreground">
            Refresh resumes {wakeTime(meta)} so Neon can sleep
          </span>
        ) : null}
        <Button
          variant="outline"
          size="sm"
          disabled={quiet || refreshing}
          aria-describedby={quiet ? hintId : undefined}
          title={
            quiet ? `Quiet hours: refresh resumes ${wakeTime(meta)}` : undefined
          }
          onClick={onRefresh}
        >
          {refreshing ? "Refreshing…" : "Refresh"}
        </Button>
      </div>
    </div>
  );
}
