import type {
  CalendarItem,
  EntityCalendarSourceKind,
} from "@cubby/schemas/calendar";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { cn } from "cn";
import {
  type ComponentProps,
  Suspense,
  useCallback,
  useMemo,
  useRef,
  useState,
} from "react";

import type { CalendarCreatableKind } from "~/domains/calendar/ui/calendar-day-panel";
import { calendarEntityFilterSpecs } from "~/domains/calendar/ui/calendar-filter-specs";
import {
  CalendarDayInspector,
  calendarInspectorTitle,
} from "~/domains/calendar/ui/calendar-inspector";
import { calendarItemCreateRequest } from "~/domains/calendar/ui/calendar-kind-registry";
import {
  formatCalendarPeriodTitle,
  getCalendarPeriodRange,
  householdCalendarDate,
} from "~/domains/calendar/ui/calendar-period";
import { calendarRead } from "~/domains/calendar/ui/calendar-read";
import type { CalendarRecordRef } from "~/domains/calendar/ui/calendar-search";
import { useCalendarDayRefresh } from "~/domains/calendar/ui/use-calendar-day-refresh";
import type {
  EntityEditDialog as EntityEditDialogComponent,
  EntityEditDialogRequest,
} from "~/entity/editing/entity-edit-dialog";
import type { ListSearch } from "~/entity/entity-list/list-slot-types";
import { prefetchEntityPreview } from "~/entity/entity-query";
import {
  buildFiltersFromManifest,
  filterGetterFromSearch,
} from "~/entity/filters";
import { calendar } from "~/integrations/tanstack-query/generated/domains/calendar.gen";
import { formatCalendarDay } from "~/lib/date-format";
import { householdLocalDate, shiftPlainDate } from "~/lib/household-date";
import { formatPlainDate } from "~/lib/plain-date";
import { useHouseholdToday } from "~/lib/use-household-today";
import { browserOnlyLazy } from "~/ui/primitives/browser-only-lazy";
import { Button } from "~/ui/primitives/button";
import { Skeleton } from "~/ui/primitives/skeleton";
import { FloatingInspectorLayout } from "~/ui/surfaces/floating-inspector";
import { PrevNextButtons } from "~/ui/surfaces/prev-next-buttons";

const LazyEntityEditDialog = browserOnlyLazy<
  ComponentProps<typeof EntityEditDialogComponent>
>(
  import.meta.env.SSR
    ? null
    : () =>
        import("~/entity/editing/entity-edit-dialog").then(
          ({ EntityEditDialog }) => ({
            default: EntityEditDialog,
          }),
        ),
);

const SOURCE: EntityCalendarSourceKind = "task";
const LOCKED_KINDS: EntityCalendarSourceKind[] = [SOURCE];
const WEEK_DAYS = 7;

/** The row inspector the strip shares the floating card's edge with. */
interface TasksRowInspector {
  open: boolean;
  /** Identifies the open row, so a retarget also yields the card. */
  key: string | undefined;
  close: () => void;
}

/**
 * The household week above the Tasks list: each day with the open Tasks the
 * Calendar files on it, under the list's own filters. A day opens the
 * Calendar's Day inspector floating over the list, so the table keeps its
 * scroll, selection and filters; the Day card and a row's card take turns.
 */
export function TasksDateStrip({
  search,
  rowInspector,
}: {
  search: ListSearch;
  rowInspector: TasksRowInspector;
}) {
  const queryClient = useQueryClient();
  const today = useHouseholdToday() ?? householdLocalDate();
  useCalendarDayRefresh();

  const [anchor, setAnchor] = useState<string | undefined>();
  const anchorDate = anchor ?? today;
  const week = useMemo(() => {
    const range = getCalendarPeriodRange(
      householdCalendarDate(anchorDate),
      "week",
    );
    const start = formatPlainDate(range.activeStart);
    return {
      start,
      endExclusive: formatPlainDate(range.activeEnd),
      days: Array.from({ length: WEEK_DAYS }, (_, index) =>
        shiftPlainDate(start, index),
      ),
      title: formatCalendarPeriodTitle(
        range.activeStart,
        "week",
        range.activeEnd,
      ),
    };
  }, [anchorDate]);
  const holdsToday = week.start <= today && today < week.endExclusive;

  // The same manifest filters the Tasks Calendar view reads from this URL,
  // so a day's count and its Day inspector match what that view files there.
  const specs = useMemo(
    () => calendarEntityFilterSpecs(queryClient, SOURCE),
    [queryClient],
  );
  const filters = useMemo(
    () => ({
      filters: {
        [SOURCE]: buildFiltersFromManifest(
          specs,
          filterGetterFromSearch(specs, search),
        ),
      },
    }),
    [search, specs],
  );
  // The Calendar's own week read: one cache entry with its Week view.
  const read = useMemo(
    () =>
      calendarRead({
        period: "week",
        anchorDate,
        today,
        filters,
        lockedKinds: LOCKED_KINDS,
      }),
    [anchorDate, filters, today],
  );
  const counts = useQuery(calendar.range.queryOptions(read.input));

  const [day, setDay] = useState<string | undefined>();
  const [record, setRecord] = useState<CalendarRecordRef | undefined>();
  const closeDay = useCallback(() => {
    setDay(undefined);
    setRecord(undefined);
  }, []);

  // A row's card opening (or moving to another row) takes the edge back.
  const rowKey = rowInspector.open ? (rowInspector.key ?? "open") : null;
  const [seenRowKey, setSeenRowKey] = useState(rowKey);
  if (rowKey !== seenRowKey) {
    setSeenRowKey(rowKey);
    if (rowKey !== null && day !== undefined) {
      setDay(undefined);
      setRecord(undefined);
    }
  }

  const { close: closeRow } = rowInspector;
  const openDay = useCallback(
    (next: string) => {
      setRecord(undefined);
      if (next === day) {
        setDay(undefined);
        return;
      }
      closeRow();
      setDay(next);
    },
    [closeRow, day],
  );
  /** J/K in the Day card: the strip follows into the neighbouring week. */
  const stepDay = useCallback(
    (next: string) => {
      setRecord(undefined);
      setDay(next);
      if (next < week.start || next >= week.endExclusive) setAnchor(next);
    },
    [week.endExclusive, week.start],
  );
  const inspect = useCallback(
    (item: CalendarItem) => {
      if (item.kind !== "event")
        void prefetchEntityPreview(queryClient, item.kind, item.id);
      setRecord({ kind: item.kind, id: item.id });
    },
    [queryClient],
  );
  const [createRequest, setCreateRequest] =
    useState<EntityEditDialogRequest | null>(null);
  const create = useCallback(
    (kind: CalendarCreatableKind) =>
      setCreateRequest(calendarItemCreateRequest(kind, day)),
    [day],
  );

  const hostRef = useRef<HTMLDivElement>(null);
  const selectedDayBox = useCallback(() => {
    if (!day) return null;
    const cell = hostRef.current?.querySelector(
      `[data-tasks-strip-day="${day}"]`,
    );
    return cell?.getBoundingClientRect() ?? null;
  }, [day]);

  const shiftWeek = (direction: -1 | 1) => {
    closeDay();
    const next = shiftPlainDate(week.start, direction * WEEK_DAYS);
    const nextHoldsToday =
      next <= today && today < shiftPlainDate(next, WEEK_DAYS);
    setAnchor(nextHoldsToday ? undefined : next);
  };

  return (
    <>
      <FloatingInspectorLayout
        panel={
          day ? (
            <CalendarDayInspector
              day={day}
              input={read.input}
              today={today}
              record={record}
              onRecordChange={setRecord}
              onInspect={inspect}
              onDayChange={stepDay}
              onClose={closeDay}
              onCreate={create}
            />
          ) : null
        }
        title={
          day ? calendarInspectorTitle({ kind: "day", day }, undefined) : "Day"
        }
        onClose={closeDay}
        selection={day ? selectedDayBox : undefined}
      >
        <section
          ref={hostRef}
          aria-label="Tasks by day"
          data-tasks-date-strip=""
          className="flex min-w-0 flex-wrap items-stretch border-b border-border bg-card"
        >
          <div className="flex shrink-0 items-center gap-1 border-hairline-soft px-2 py-1 max-sm:w-full max-sm:justify-between sm:border-e md:px-4">
            <PrevNextButtons
              compact
              previous={{
                label: "Previous week",
                onClick: () => shiftWeek(-1),
              }}
              next={{ label: "Next week", onClick: () => shiftWeek(1) }}
            >
              <Button
                type="button"
                variant="outline"
                size="xs"
                className="text-xs"
                disabled={holdsToday}
                onClick={() => {
                  closeDay();
                  setAnchor(undefined);
                }}
              >
                Today
              </Button>
            </PrevNextButtons>
            <span className="ps-1 text-xs text-muted-foreground tabular-nums sm:max-lg:hidden">
              {week.title}
            </span>
          </div>
          <ol className="grid min-w-0 flex-1 basis-64 grid-cols-7 max-sm:basis-full">
            {week.days.map((date) => (
              <li
                key={date}
                className="min-w-0 border-e border-hairline-soft last:border-e-0"
              >
                <StripDay
                  date={date}
                  today={today}
                  selected={date === day}
                  summary={
                    counts.data
                      ? (counts.data.days[date] ?? EMPTY_COUNTS)
                      : undefined
                  }
                  onSelect={openDay}
                />
              </li>
            ))}
          </ol>
          {counts.isError && !counts.data ? (
            <div className="flex shrink-0 items-center border-s border-hairline-soft px-2">
              <Button
                type="button"
                variant="ghost"
                size="xs"
                className="text-xs text-muted-foreground"
                onClick={() => void counts.refetch()}
              >
                Counts unavailable · Retry
              </Button>
            </div>
          ) : null}
        </section>
      </FloatingInspectorLayout>
      {createRequest ? (
        <Suspense fallback={null}>
          <LazyEntityEditDialog
            open
            onOpenChange={(open) => {
              if (!open) setCreateRequest(null);
            }}
            request={createRequest}
          />
        </Suspense>
      ) : null}
    </>
  );
}

type DayCounts = { taskCount: number; openTaskCount: number };
const EMPTY_COUNTS: DayCounts = { taskCount: 0, openTaskCount: 0 };

const plural = (count: number, word: string) =>
  `${count} ${word}${count === 1 ? "" : "s"}`;

/** What a day holds, in words: the label a reader hears and the hover reads. */
function countsText(summary: DayCounts | undefined) {
  if (!summary) return "counts loading";
  const done = summary.taskCount - summary.openTaskCount;
  if (summary.taskCount === 0) return "no tasks";
  return [
    summary.openTaskCount > 0
      ? plural(summary.openTaskCount, "open task")
      : "no open tasks",
    done > 0 ? `${done} done` : null,
  ]
    .filter(Boolean)
    .join(", ");
}

function StripDay({
  date,
  today,
  selected,
  summary,
  onSelect,
}: {
  date: string;
  today: string;
  selected: boolean;
  /** Undefined while the week reads. */
  summary: DayCounts | undefined;
  onSelect: (date: string) => void;
}) {
  const isToday = date === today;
  const past = date < today;
  const zoned = householdCalendarDate(date);
  const words = countsText(summary);
  const done = summary ? summary.taskCount - summary.openTaskCount : 0;
  return (
    <button
      type="button"
      data-tasks-strip-day={date}
      data-today={isToday || undefined}
      aria-pressed={selected}
      aria-label={`${formatCalendarDay(zoned, "weekdayLongMonthDay")}${isToday ? " (today)" : ""}: ${words}`}
      title={words}
      onClick={() => onSelect(date)}
      className={cn(
        "flex h-full min-h-8 w-full min-w-0 items-center justify-center gap-1.5 px-1 text-xs transition-colors outline-none hover:bg-well focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset max-sm:min-h-14 max-sm:flex-col max-sm:gap-0",
        selected &&
          "bg-well text-foreground-strong shadow-[inset_0_-2px_0_var(--color-primary)]",
      )}
    >
      <span
        aria-hidden
        className={cn(
          "text-2xs tracking-wide uppercase",
          past && !isToday
            ? "text-muted-foreground/70"
            : "text-muted-foreground",
        )}
      >
        {formatCalendarDay(zoned, "weekdayShort")}
      </span>
      <span
        aria-hidden
        className={cn(
          "flex h-5 min-w-5 shrink-0 items-center justify-center rounded-chip px-1 font-medium tabular-nums",
          past && !isToday && "text-muted-foreground",
          // The fill marks today, as on the Calendar's day cells.
          isToday && "bg-primary font-normal text-primary-foreground",
        )}
      >
        {zoned.getDate()}
      </span>
      <span
        aria-hidden
        className="flex h-4 min-w-4 justify-center rounded-chip bg-tray text-2xs tabular-nums empty:bg-transparent"
      >
        {summary === undefined ? (
          <Skeleton className="size-3" />
        ) : summary.openTaskCount > 0 ? (
          <span className="text-foreground">{summary.openTaskCount}</span>
        ) : done > 0 ? (
          <span className="text-muted-foreground">✓</span>
        ) : null}
      </span>
    </button>
  );
}
