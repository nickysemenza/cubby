import { cn } from "cn";
import {
  cloneElement,
  useCallback,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import {
  ActivityCalendar,
  type Activity,
  type DayIndex,
  type DayName,
} from "react-activity-calendar";

import "react-activity-calendar/tooltips.css";

import { formatCalendarDay } from "~/lib/date-format";
import { useColorScheme } from "~/lib/hooks/use-appearance";
import { useHydrated } from "~/lib/hooks/use-hydrated";

import { activityLevels, type ActivityDay } from "./activity-levels";
import { ChartCard, type ChartRowsDatum } from "./chart-card";

export type { ActivityDay } from "./activity-levels";

interface ActivityCalendarLegendItem {
  key: string;
  label: string;
  fill: string;
  stroke?: string;
  dashed?: boolean;
}

export type ActivityDayState =
  | "observed"
  | "missing"
  | "partial"
  | "estimated"
  | "projected";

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
  /** First and last ISO day shown; missing days read as zero unless marked missing. */
  from?: string;
  to?: string;
  title?: ReactNode;
  meta?: ReactNode;
  controls?: ReactNode;
  /** Accessible name of the calendar and rows twin, such as "Daily spend". */
  rowsLabel: string;
  formatCount?: (count: number) => string;
  /** Tooltip, screen-reader, and row text for one day; defaults to "<date> · <count>". */
  describeDay?: (day: ActivityDay) => string;
  /** Click or press Enter/Space on a day block or its row to filter by that date. */
  onSelectDay?: (date: string) => void;
  /** Explicit ISO dates with no observation (styled distinctly from observed zero). */
  missingDates?: ReadonlySet<string> | readonly string[];
  /** Per-date observation quality/state (observed, missing, partial, estimated, projected). */
  dayStates?:
    | ReadonlyMap<string, ActivityDayState>
    | Readonly<Record<string, ActivityDayState>>;
  /** Treat dates within [from, to] that are absent from `days` as missing instead of zero. */
  treatUnlistedAsMissing?: boolean;
  /** Label used for missing days in descriptions, legend, and rows (default "No data"). */
  missingLabel?: string;
  /** Use each day's integer count directly as its color level (0..5) instead of quantiles. */
  fixedLevels?: boolean;
  /** Replace the default Less..More ramp legend with exact categorical swatches. */
  legendItems?: readonly ActivityCalendarLegendItem[];
  /** Consistent start of week (0 = Sunday, 1 = Monday, ...; defaults to 0). */
  weekStart?: DayIndex;
  /** Show weekday labels beside the calendar grid. */
  showWeekdayLabels?: boolean | DayName[];
  blockSize?: number;
  blockMargin?: number;
  /** Quiet note under the calendar, such as "Coverage, not a streak". */
  footer?: ReactNode;
  className?: string;
}

function readDayState(
  date: string,
  {
    providedDates,
    missingSet,
    dayStates,
    treatUnlistedAsMissing,
  }: {
    providedDates: ReadonlySet<string>;
    missingSet: ReadonlySet<string> | null;
    dayStates?:
      | ReadonlyMap<string, ActivityDayState>
      | Readonly<Record<string, ActivityDayState>>;
    treatUnlistedAsMissing: boolean;
  },
): ActivityDayState {
  if (dayStates instanceof Map) {
    const explicit = dayStates.get(date);
    if (explicit) return explicit;
  } else if (dayStates && date in dayStates) {
    const explicit = (dayStates as Readonly<Record<string, ActivityDayState>>)[
      date
    ];
    if (explicit) return explicit;
  }
  if (missingSet?.has(date)) return "missing";
  if (treatUnlistedAsMissing && !providedDates.has(date)) return "missing";
  return "observed";
}

function enumerateIsoRange(startIso: string, endIso: string): string[] {
  const start = new Date(`${startIso}T00:00:00Z`);
  const end = new Date(`${endIso}T00:00:00Z`);
  const startMs = start.getTime();
  const endMs = end.getTime();
  if (Number.isNaN(startMs) || Number.isNaN(endMs) || startMs > endMs) {
    return [];
  }
  const dates: string[] = [];
  for (
    let ms = startMs;
    ms <= endMs && dates.length < 4_000;
    ms += 86_400_000
  ) {
    dates.push(new Date(ms).toISOString().slice(0, 10));
  }
  return dates;
}

function computeAlignedMonthLabels(
  allDates: readonly string[],
  weekStart: DayIndex,
): Array<{ column: number; label: string }> {
  if (allDates.length === 0) return [];
  const firstDow = new Date(`${allDates[0]}T00:00:00Z`).getUTCDay();
  const leadingOffset = (firstDow - weekStart + 7) % 7;
  const totalWeeks = Math.ceil((allDates.length + leadingOffset) / 7);
  const labels: Array<{ column: number; label: string }> = [];
  let prevMonth = "";

  for (let col = 0; col < totalWeeks; col++) {
    const startIdx = Math.max(0, col * 7 - leadingOffset);
    const endIdx = Math.min(allDates.length - 1, col * 7 + 6 - leadingOffset);
    if (startIdx > endIdx) continue;
    // Prefer the month of the first day of a month inside this week, else the week's first day.
    let anchorDate = allDates[startIdx]!;
    for (let i = startIdx; i <= endIdx; i++) {
      const d = allDates[i]!;
      if (d.endsWith("-01")) {
        anchorDate = d;
        break;
      }
    }
    const monthKey = anchorDate.slice(0, 7);
    if (monthKey !== prevMonth) {
      labels.push({
        column: col,
        label: formatCalendarDay(anchorDate, "monthShort"),
      });
      prevMonth = monthKey;
    }
  }

  // Drop only a crowded leading label (when the next month begins 1 week later),
  // while always keeping a trailing month with >= 1 week so Dec is never dropped.
  if (labels.length > 1 && labels[1]!.column - labels[0]!.column < 2) {
    labels.shift();
  }
  return labels;
}

/**
 * GitHub-style calendar heatmap in the Orchard sheet (daily spend, meal
 * logging coverage, Runs per day). Levels use `--secondary` for observed zero
 * days, `--chart-seq-1..5` for positive quantiles, and an open dashed outline
 * for missing/unobserved days. CSS variables keep server and client fills
 * identical; only the floating tooltip layer needs a browser.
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
  missingDates,
  dayStates,
  treatUnlistedAsMissing = false,
  missingLabel = "No data",
  fixedLevels = false,
  legendItems,
  weekStart = 0,
  showWeekdayLabels = false,
  blockSize = 11,
  blockMargin = 3,
  footer,
  className,
}: ActivityCalendarCardProps) {
  const scheme = useColorScheme();
  const hydrated = useHydrated();
  const summaryId = useId();
  const gridRef = useRef<HTMLElement>(null);

  const data = useMemo(() => {
    const leveled = activityLevels(days, { from, to, maxLevel: MAX_LEVEL });
    if (!fixedLevels) return leveled;
    return leveled.map((item) => ({
      ...item,
      level: Math.max(0, Math.min(MAX_LEVEL, Math.round(item.count))),
    }));
  }, [days, from, to, fixedLevels]);

  const providedDates = useMemo(
    () => new Set(days.map((day) => day.date)),
    [days],
  );

  const missingSet = useMemo(() => {
    if (!missingDates) return null;
    return missingDates instanceof Set ? missingDates : new Set(missingDates);
  }, [missingDates]);

  const allDates = useMemo(() => {
    if (data.length === 0) return [];
    const first = data[0]!.date;
    const last = data[data.length - 1]!.date;
    return enumerateIsoRange(first, last);
  }, [data]);

  const dateToIndex = useMemo(() => {
    const map = new Map<string, number>();
    for (let i = 0; i < allDates.length; i++) {
      map.set(allDates[i]!, i);
    }
    return map;
  }, [allDates]);

  const stateOf = useCallback(
    (date: string): ActivityDayState =>
      readDayState(date, {
        providedDates,
        missingSet,
        dayStates,
        treatUnlistedAsMissing,
      }),
    [providedDates, missingSet, dayStates, treatUnlistedAsMissing],
  );

  const missingCount = useMemo(() => {
    if (!missingSet && !dayStates && !treatUnlistedAsMissing) return 0;
    let count = 0;
    for (const date of allDates) {
      if (stateOf(date) === "missing") count++;
    }
    return count;
  }, [allDates, dayStates, missingSet, stateOf, treatUnlistedAsMissing]);

  const describeWithState = useCallback(
    (day: ActivityDay, state: ActivityDayState) => {
      if (describeDay) return describeDay(day);
      const formattedDate = formatCalendarDay(day.date, "dateShort");
      if (state === "missing") return `${formattedDate} · ${missingLabel}`;
      if (state !== "observed") {
        return `${formattedDate} · ${formatCount(day.count)} · ${state}`;
      }
      return `${formattedDate} · ${formatCount(day.count)}`;
    },
    [describeDay, formatCount, missingLabel],
  );

  // Deterministic initial roving-tabindex date (identical on server and client).
  const defaultFocusDate = useMemo(() => {
    for (let i = data.length - 1; i >= 0; i--) {
      if (data[i]!.count !== 0) return data[i]!.date;
    }
    return allDates[allDates.length - 1] ?? null;
  }, [allDates, data]);

  const [focusedDate, setFocusedDate] = useState<string | null>(null);
  const activeFocusDate =
    focusedDate && dateToIndex.has(focusedDate)
      ? focusedDate
      : defaultFocusDate;

  const dataByDate = useMemo(() => {
    const map = new Map<string, ActivityDay>();
    for (const day of data) map.set(day.date, day);
    return map;
  }, [data]);

  const focusedAnnouncement = useMemo(() => {
    if (!focusedDate) return "";
    const day = dataByDate.get(focusedDate) ?? { date: focusedDate, count: 0 };
    return describeWithState(day, stateOf(focusedDate));
  }, [focusedDate, dataByDate, describeWithState, stateOf]);

  const summaryText = useMemo(() => {
    if (allDates.length === 0) return `${rowsLabel}: no dates in range.`;
    const activeDays = data.filter(
      (day) => day.count !== 0 && stateOf(day.date) !== "missing",
    ).length;
    const range = `${formatCalendarDay(allDates[0]!, "dateShort")} to ${formatCalendarDay(allDates[allDates.length - 1]!, "dateShort")}`;
    const missingPart =
      missingCount > 0
        ? `, ${missingCount} days with ${missingLabel.toLowerCase()}`
        : "";
    return `${rowsLabel}, ${range}. ${activeDays} active days${missingPart}. Use arrow keys to inspect individual days${onSelectDay ? " and Enter to select" : ""}.`;
  }, [
    allDates,
    data,
    missingCount,
    missingLabel,
    onSelectDay,
    rowsLabel,
    stateOf,
  ]);

  const colors = [...LEVEL_VARS];

  const rows: ChartRowsDatum[] = useMemo(() => {
    const includeMissing =
      Boolean(missingSet) || Boolean(dayStates) || treatUnlistedAsMissing;
    if (!includeMissing) {
      return data
        .filter((day) => day.count !== 0)
        .map((day) => ({
          key: day.date,
          label: formatCalendarDay(day.date, "dateShort"),
          value: day.count,
          formatValue: (value) => (value === null ? "—" : formatCount(value)),
          onSelect: onSelectDay ? () => onSelectDay(day.date) : undefined,
        }));
    }
    const result: ChartRowsDatum[] = [];
    for (const date of allDates) {
      const state = stateOf(date);
      const entry = dataByDate.get(date);
      const formattedDate = formatCalendarDay(date, "dateShort");
      if (state === "missing") {
        result.push({
          key: date,
          label: formattedDate,
          value: null,
          detail: missingLabel,
          formatValue: (value) => (value === null ? "—" : formatCount(value)),
          onSelect: onSelectDay ? () => onSelectDay(date) : undefined,
        });
      } else if (entry && entry.count !== 0) {
        result.push({
          key: date,
          label: formattedDate,
          value: entry.count,
          detail: state !== "observed" ? state : undefined,
          formatValue: (value) => (value === null ? "—" : formatCount(value)),
          onSelect: onSelectDay ? () => onSelectDay(date) : undefined,
        });
      }
    }
    return result;
  }, [
    allDates,
    data,
    dataByDate,
    dayStates,
    formatCount,
    missingLabel,
    missingSet,
    onSelectDay,
    stateOf,
    treatUnlistedAsMissing,
  ]);

  const moveFocusToIndex = (index: number) => {
    const clamped = Math.max(0, Math.min(allDates.length - 1, index));
    const nextDate = allDates[clamped];
    if (!nextDate) return;
    setFocusedDate(nextDate);
    const target = gridRef.current?.querySelector<SVGRectElement>(
      `rect[data-date="${nextDate}"]`,
    );
    target?.focus();
  };

  const handleBlockKeyDown = (
    event: KeyboardEvent<SVGRectElement>,
    date: string,
  ) => {
    const currentIndex = dateToIndex.get(date);
    if (currentIndex === undefined) return;
    switch (event.key) {
      case "ArrowRight":
        event.preventDefault();
        moveFocusToIndex(currentIndex + 1);
        return;
      case "ArrowLeft":
        event.preventDefault();
        moveFocusToIndex(currentIndex - 1);
        return;
      case "ArrowDown":
        event.preventDefault();
        moveFocusToIndex(currentIndex + 7);
        return;
      case "ArrowUp":
        event.preventDefault();
        moveFocusToIndex(currentIndex - 7);
        return;
      case "Home":
        event.preventDefault();
        moveFocusToIndex(0);
        return;
      case "End":
        event.preventDefault();
        moveFocusToIndex(allDates.length - 1);
        return;
      case "Enter":
      case " ":
        if (onSelectDay) {
          event.preventDefault();
          onSelectDay(date);
        }
        return;
      default:
        return;
    }
  };

  const monthLabels = useMemo(
    () => computeAlignedMonthLabels(allDates, weekStart),
    [allDates, weekStart],
  );
  const weekStep = blockSize + blockMargin;
  // Header row, seven day rows, legend row.
  const height = 7 * weekStep + 44;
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
      <section
        ref={gridRef}
        data-slot="activity-calendar"
        aria-label={rowsLabel}
        aria-describedby={summaryId}
        className={cn(
          "min-w-0 overflow-x-auto text-muted-foreground [&_rect[data-date]:focus-visible]:outline-2 [&_rect[data-date]:focus-visible]:outline-offset-1 [&_rect[data-date]:focus-visible]:outline-ring",
          onSelectDay && "[&_rect[data-date]]:cursor-pointer",
        )}
        style={{ minHeight: height }}
      >
        <span id={summaryId} className="sr-only">
          {summaryText}
        </span>
        <span aria-live="polite" className="sr-only">
          {focusedAnnouncement}
        </span>
        {data.length > 0 ? (
          <>
            {monthLabels.length > 0 ? (
              <div
                aria-hidden="true"
                data-slot="activity-calendar-months"
                className={cn(
                  "relative mb-1 h-4 text-2xs text-muted-foreground",
                  showWeekdayLabels && "ml-8",
                )}
              >
                {monthLabels.map((item) => (
                  <span
                    key={`${item.column}-${item.label}`}
                    style={{ left: item.column * weekStep }}
                    className="absolute top-0 whitespace-nowrap"
                  >
                    {item.label}
                  </span>
                ))}
              </div>
            ) : null}
            <ActivityCalendar
              data={data}
              maxLevel={MAX_LEVEL}
              weekStart={weekStart}
              showMonthLabels={false}
              showWeekdayLabels={showWeekdayLabels}
              showColorLegend={!legendItems}
              colorScheme={scheme}
              theme={{ light: colors, dark: colors }}
              blockSize={blockSize}
              blockMargin={blockMargin}
              blockRadius={2}
              fontSize={11}
              showTotalCount={false}
              labels={{ legend: { less: "Less", more: "More" } }}
              tooltips={
                hydrated
                  ? {
                      activity: {
                        text: (activity: Activity) =>
                          describeWithState(activity, stateOf(activity.date)),
                        withArrow: false,
                      },
                    }
                  : undefined
              }
              renderBlock={(block, activity) => {
                const state = stateOf(activity.date);
                const label = describeWithState(activity, state);
                const isMissing = state === "missing";
                const isQualified =
                  state === "partial" ||
                  state === "estimated" ||
                  state === "projected";
                const stateAttributes = { "data-state": state };
                return cloneElement(block, {
                  role: onSelectDay ? "button" : "gridcell",
                  tabIndex: activity.date === activeFocusDate ? 0 : -1,
                  "aria-label": label,
                  ...stateAttributes,
                  ...(isMissing
                    ? {
                        fill: "transparent",
                        stroke: "var(--border)",
                        strokeWidth: 1,
                        strokeDasharray: "2 1.5",
                      }
                    : isQualified
                      ? {
                          stroke: "var(--muted-foreground)",
                          strokeWidth: 1,
                          strokeDasharray: "2 1.5",
                          fillOpacity:
                            state === "estimated" || state === "projected"
                              ? 0.72
                              : undefined,
                        }
                      : {}),
                  onClick: onSelectDay
                    ? () => onSelectDay(activity.date)
                    : undefined,
                  onFocus: () => setFocusedDate(activity.date),
                  onKeyDown: (event: KeyboardEvent<SVGRectElement>) =>
                    handleBlockKeyDown(event, activity.date),
                });
              }}
            />
            {legendItems && legendItems.length > 0 ? (
              <div
                data-slot="activity-calendar-legend"
                className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-2xs text-muted-foreground"
              >
                {legendItems.map((item) => (
                  <span
                    key={item.key}
                    className="inline-flex items-center gap-1.5"
                  >
                    <span
                      aria-hidden="true"
                      style={{
                        backgroundColor: item.fill,
                        borderColor: item.stroke ?? "transparent",
                        borderStyle: item.dashed ? "dashed" : "solid",
                        borderWidth: item.stroke ? 1 : 0,
                      }}
                      className="inline-block size-2.5 shrink-0 rounded-[2px]"
                    />
                    <span>{item.label}</span>
                  </span>
                ))}
              </div>
            ) : missingCount > 0 ? (
              <div
                data-slot="activity-calendar-missing-legend"
                className="mt-1.5 flex items-center gap-1.5 text-2xs text-muted-foreground"
              >
                <span
                  aria-hidden="true"
                  className="inline-block size-2.5 rounded-[2px] border border-dashed border-border bg-transparent"
                />
                <span>{missingLabel}</span>
              </div>
            ) : null}
          </>
        ) : null}
      </section>
    </ChartCard>
  );
}
