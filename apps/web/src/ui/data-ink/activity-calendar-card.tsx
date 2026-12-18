import { cn } from "cn";
import { cloneElement, useMemo, type ReactNode } from "react";
import { ActivityCalendar, type Activity } from "react-activity-calendar";

import "react-activity-calendar/tooltips.css";

import { useChartTokens } from "~/lib/chart-theme";
import { useColorScheme } from "~/lib/hooks/use-appearance";
import { useHydrated } from "~/lib/hooks/use-hydrated";

import { activityLevels, type ActivityDay } from "./activity-levels";
import { ChartCard, type ChartRowsDatum } from "./chart-card";

export type { ActivityDay } from "./activity-levels";

const MAX_LEVEL = 5;
const LEVEL_VARS = [
  "var(--secondary)",
  "var(--chart-seq-1)",
  "var(--chart-seq-2)",
  "var(--chart-seq-3)",
  "var(--chart-seq-4)",
  "var(--chart-seq-5)",
] as const;

export interface ActivityCalendarCardProps {
  days: readonly ActivityDay[];
  /** First and last ISO day shown; missing days read as zero. */
  from?: string;
  to?: string;
  title?: ReactNode;
  meta?: ReactNode;
  controls?: ReactNode;
  /** Accessible name of the rows twin, such as "Daily spend". */
  rowsLabel: string;
  formatCount?: (count: number) => string;
  /** Tooltip and row text for one day; defaults to "<date> · <count>". */
  describeDay?: (day: ActivityDay) => string;
  /** Click a day block or its row to filter by that date. */
  onSelectDay?: (date: string) => void;
  blockSize?: number;
  blockMargin?: number;
  /** Quiet note under the calendar, such as "Coverage, not a streak". */
  footer?: ReactNode;
  className?: string;
}

/**
 * GitHub-style calendar heatmap in the Orchard sheet (daily spend, meal
 * logging coverage, Runs per day). Levels use `--secondary` for empty days and
 * the `--chart-seq-1..5` ramp. The calendar draws only after hydration
 * (resolved colors differ from the server's), behind a box of its own size;
 * the Rows flip lists every active day as the accessible, clickable twin.
 */
export function ActivityCalendarCard({
  days,
  from,
  to,
  title,
  meta,
  controls,
  rowsLabel,
  formatCount = String,
  describeDay,
  onSelectDay,
  blockSize = 11,
  blockMargin = 3,
  footer,
  className,
}: ActivityCalendarCardProps) {
  const tokens = useChartTokens();
  const scheme = useColorScheme();
  const hydrated = useHydrated();
  const data = useMemo(
    () => activityLevels(days, { from, to, maxLevel: MAX_LEVEL }),
    [days, from, to],
  );
  const colors = useMemo(
    () => LEVEL_VARS.map((cssVar) => tokens.resolveColor(cssVar)),
    [tokens],
  );
  const describe =
    describeDay ??
    ((day: ActivityDay) => day.date + " · " + formatCount(day.count));
  const rows: ChartRowsDatum[] = data
    .filter((day) => day.count !== 0)
    .map((day) => ({
      key: day.date,
      label: day.date,
      value: day.count,
      formatValue: (value) => (value === null ? "—" : formatCount(value)),
      onSelect: onSelectDay ? () => onSelectDay(day.date) : undefined,
    }));
  // Header row, seven day rows, legend row.
  const height = 7 * (blockSize + blockMargin) + 44;
  return (
    <ChartCard
      title={title}
      meta={meta}
      controls={controls}
      rows={rows}
      rowsLabel={rowsLabel}
      formatValue={formatCount}
      footer={footer}
      className={className}
    >
      <div
        data-slot="activity-calendar"
        className={cn(
          "min-w-0 overflow-x-auto text-muted-foreground",
          onSelectDay && "[&_rect[data-date]]:cursor-pointer",
        )}
        style={{ minHeight: height }}
      >
        {hydrated && data.length > 0 ? (
          <ActivityCalendar
            data={data}
            maxLevel={MAX_LEVEL}
            colorScheme={scheme}
            theme={{ light: colors, dark: colors }}
            blockSize={blockSize}
            blockMargin={blockMargin}
            blockRadius={2}
            fontSize={11}
            showTotalCount={false}
            labels={{ legend: { less: "Less", more: "More" } }}
            tooltips={{
              activity: {
                text: (activity: Activity) => describe(activity),
                withArrow: false,
              },
            }}
            renderBlock={
              onSelectDay
                ? (block, activity) =>
                    cloneElement(block, {
                      onClick: () => onSelectDay(activity.date),
                    })
                : undefined
            }
          />
        ) : null}
      </div>
    </ChartCard>
  );
}
