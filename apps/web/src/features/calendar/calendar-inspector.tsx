import {
  calendarItemKey,
  isEntityCalendarItem,
  type CalendarDaySummary,
  type CalendarItem,
  type EntityCalendarItem,
  type CalendarRangeInput,
} from "@cubby/schemas/calendar";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import {
  type ComponentProps,
  Suspense,
  useLayoutEffect,
  useMemo,
  useRef,
} from "react";

import { entities } from "~/entity/entities";
import type { EntityWorkbenchInspector as EntityWorkbenchInspectorComponent } from "~/entity/entity-detail/entity-workbench-inspector";
import { DuplicateMealButton } from "~/features/meal/copy-meals";
import { calendar } from "~/integrations/tanstack-query/generated/domains/calendar.gen";
import { formatCalendarDay } from "~/lib/date-format";
import { shiftPlainDate } from "~/lib/household-date";
import { browserOnlyLazy } from "~/ui/primitives/browser-only-lazy";
import { Button } from "~/ui/primitives/button";
import { useInspectorLevel } from "~/ui/surfaces/floating-inspector";
import type { PanelDrillEntry } from "~/ui/surfaces/panel-drill";

import type { CalendarDayRange } from "./calendar-day-interaction";
import {
  CalendarDayPanel,
  type CalendarCreatableKind,
  type CalendarPanelStatus,
  CalendarRangePanel,
} from "./calendar-day-panel";
import { householdCalendarDate } from "./calendar-period";
import {
  calendarRangeDays,
  calendarRangeLabel,
  calendarRangeSummary,
} from "./calendar-range-bar";
import {
  type CalendarRecordRef,
  formatCalendarRecord,
} from "./calendar-search";

const LazyEntityWorkbenchInspector = browserOnlyLazy<
  ComponentProps<typeof EntityWorkbenchInspectorComponent>
>(
  import.meta.env.SSR
    ? null
    : () =>
        import("~/entity/entity-detail/entity-workbench-inspector").then(
          ({ EntityWorkbenchInspector }) => ({
            default: EntityWorkbenchInspector,
          }),
        ),
);

const EMPTY_DAY_SUMMARY: CalendarDaySummary = {
  actualSpend: 0,
  plannedSpend: 0,
  mealKcal: { status: "unavailable", reason: "empty" },
  taskCount: 0,
  openTaskCount: 0,
  mealCount: 0,
  dinnerCount: 0,
  unslottedMealCount: 0,
  itemIds: [],
};

/** What the inspector's root shows: a day, a dragged range, or one record. */
export type CalendarInspectorRoot =
  | { kind: "day"; day: string }
  | { kind: "range"; range: CalendarDayRange }
  | { kind: "record"; record: CalendarRecordRef };

/** A record's name until it loads: its item's title, when the read holds it. */
export const calendarRecordSeedName = (
  record: CalendarRecordRef,
  items?: readonly CalendarItem[],
) =>
  items?.find((item) => item.kind === record.kind && item.id === record.id)
    ?.title;

/** One record, as the inspector shows it at any level. */
export function CalendarRecordInspector({
  record,
  seedName,
  onClose,
}: {
  record: CalendarRecordRef;
  seedName?: string;
  onClose?: () => void;
}) {
  return (
    <Suspense
      fallback={
        <output className="block p-4 text-sm text-muted-foreground">
          Loading record…
        </output>
      }
    >
      <LazyEntityWorkbenchInspector
        key={formatCalendarRecord(record)}
        entity={record.kind}
        id={record.id}
        seedName={seedName}
        onClose={onClose}
        overviewSupplement={
          record.kind === "meal" ? (
            <div className="flex items-center justify-end border-b border-border/60 px-4 py-1.5">
              <DuplicateMealButton mealId={record.id} />
            </div>
          ) : undefined
        }
      />
    </Suspense>
  );
}

const recordDrillKey = (record: CalendarRecordRef) =>
  `record:${formatCalendarRecord(record)}`;

/**
 * Keeps the URL's record and the inspector's first drilled level in step:
 * a record named in the URL (a click, a reload) opens as the next level, and
 * popping that level (Esc, a crumb) clears it from the URL. Related records
 * drilled past it are the stack's alone.
 */
function useCalendarRecordDrill({
  record,
  seedName,
  onRecordChange,
}: {
  record?: CalendarRecordRef;
  seedName: string | undefined;
  onRecordChange: (record: CalendarRecordRef | undefined) => void;
}) {
  const level = useInspectorLevel();
  const drill = level?.drill;
  const close = level?.close;
  const wanted = record ? recordDrillKey(record) : undefined;
  const first = drill?.stack[0];
  const firstKey = first?.key;
  const applied = useRef<string | undefined>(undefined);
  const previousFirst = useRef(firstKey);
  const anchor = useRef<HTMLSpanElement>(null);
  const latest = useRef({ record, seedName, onRecordChange, close });
  latest.current = { record, seedName, onRecordChange, close };

  useLayoutEffect(() => {
    if (!drill) return;
    const was = previousFirst.current;
    previousFirst.current = firstKey;
    const { record: target, seedName: name, close: closeAll } = latest.current;
    if (wanted !== applied.current) {
      // The URL moved: the stack follows.
      applied.current = wanted;
      if (target && firstKey !== wanted) {
        drill.clear();
        drill.push({
          key: recordDrillKey(target),
          title: name ?? entities[target.kind].label,
          content: (
            <CalendarRecordInspector
              record={target}
              seedName={name}
              onClose={closeAll}
            />
          ),
        } satisfies PanelDrillEntry);
        // The opener hid with its level; focus lands on the stack.
        const stack = anchor.current?.closest<HTMLElement>(
          "[data-inspector-stack]",
        );
        requestAnimationFrame(() => {
          const active = document.activeElement;
          if (!active || active === document.body)
            stack?.focus({ preventScroll: true });
        });
      } else if (!target && firstKey) drill.clear();
      return;
    }
    // The stack moved under a steady URL (Esc, a crumb): the URL follows.
    if (wanted && was === wanted && firstKey !== wanted)
      latest.current.onRecordChange(undefined);
  }, [drill, firstKey, wanted]);

  // A reload restores the record before its name is known; the crumb takes
  // the name once the day's items arrive.
  const firstTitle = first?.title;
  const depth = drill?.stack.length ?? 0;
  useLayoutEffect(() => {
    const { record: target, seedName: name, close: closeAll } = latest.current;
    if (!drill || !target || !name || depth !== 1) return;
    if (firstKey !== wanted || firstTitle === name) return;
    drill.push({
      key: recordDrillKey(target),
      title: name,
      content: (
        <CalendarRecordInspector
          record={target}
          seedName={name}
          onClose={closeAll}
        />
      ),
    });
  }, [depth, drill, firstKey, firstTitle, seedName, wanted]);

  return <span ref={anchor} hidden />;
}

/**
 * The read a panel's days come from: the calendar's own read when the days
 * fall inside it (one cache entry, no second request), else a read of just
 * those days. Today's read rolls late items forward, as the grid's does.
 */
function usePanelRead(
  input: CalendarRangeInput,
  start: string,
  endExclusive: string,
  today: string,
) {
  const panelInput = useMemo<CalendarRangeInput>(() => {
    if (start >= input.startDate && endExclusive <= input.endDateExclusive)
      return input;
    const { rollForwardTo: _rolled, ...rest } = input;
    return {
      ...rest,
      startDate: start,
      endDateExclusive: endExclusive,
      ...(start <= today && today < endExclusive
        ? { rollForwardTo: today }
        : {}),
    };
  }, [endExclusive, input, start, today]);
  const query = useQuery({
    ...calendar.range.queryOptions(panelInput),
    placeholderData: keepPreviousData,
  });
  const status: CalendarPanelStatus =
    query.isError && !query.data
      ? { kind: "error", onRetry: () => void query.refetch() }
      : query.data
        ? { kind: "ready" }
        : { kind: "loading" };
  return { data: query.data, status, placeholder: query.isPlaceholderData };
}

/** The items whose server buckets put them on `day`. */
/** The day's entity items; Google Calendar events have no inspector card yet. */
function itemsOnDay(
  items: readonly CalendarItem[],
  summary: CalendarDaySummary | undefined,
): EntityCalendarItem[] {
  if (!summary) return [];
  const keys = new Set(summary.itemIds);
  return items.filter(
    (item): item is EntityCalendarItem =>
      isEntityCalendarItem(item) && keys.has(calendarItemKey(item)),
  );
}

interface CalendarPanelSelection {
  record?: CalendarRecordRef;
  onRecordChange: (record: CalendarRecordRef | undefined) => void;
  onInspect: (item: EntityCalendarItem) => void;
}

/** The inspector's day: reads the day, lists it, drills into its records. */
export function CalendarDayInspector({
  day,
  input,
  today,
  record,
  onRecordChange,
  onInspect,
  onDayChange,
  onClose,
  onCreate,
}: CalendarPanelSelection & {
  day: string;
  input: CalendarRangeInput;
  today: string;
  onDayChange: (day: string) => void;
  onClose: () => void;
  onCreate: (kind: CalendarCreatableKind) => void;
}) {
  const { data, status, placeholder } = usePanelRead(
    input,
    day,
    shiftPlainDate(day, 1),
    today,
  );
  const summary = data?.days[day];
  // A step past the read shows the old read until the day's own arrives.
  const settled = status.kind === "ready" && !(placeholder && !summary);
  const items = useMemo(
    () => (settled && data ? itemsOnDay(data.items, summary) : []),
    [data, settled, summary],
  );
  const drill = useCalendarRecordDrill({
    record,
    seedName: record ? calendarRecordSeedName(record, data?.items) : undefined,
    onRecordChange,
  });
  return (
    <>
      {drill}
      <CalendarDayPanel
        day={day}
        items={items}
        summary={summary ?? EMPTY_DAY_SUMMARY}
        today={today}
        status={settled ? status : { kind: "loading" }}
        onDayChange={onDayChange}
        onClose={onClose}
        onCreate={onCreate}
        onInspect={onInspect}
      />
    </>
  );
}

/** A dragged range opened as a list in the inspector. */
export function CalendarRangeInspector({
  range,
  input,
  today,
  record,
  onRecordChange,
  onInspect,
  onClose,
  onShowAsWeeks,
}: CalendarPanelSelection & {
  range: CalendarDayRange;
  input: CalendarRangeInput;
  today: string;
  onClose: () => void;
  /** Long periods: step into the range's own weeks, keeping this card open. */
  onShowAsWeeks?: () => void;
}) {
  const { data, status } = usePanelRead(
    input,
    range.start,
    shiftPlainDate(range.end, 1),
    today,
  );
  const days = useMemo(
    () =>
      calendarRangeDays(range).map((day) => ({
        day,
        items: data ? itemsOnDay(data.items, data.days[day]) : [],
      })),
    [data, range],
  );
  const drill = useCalendarRecordDrill({
    record,
    seedName: record ? calendarRecordSeedName(record, data?.items) : undefined,
    onRecordChange,
  });
  return (
    <>
      {drill}
      <CalendarRangePanel
        title={calendarRangeLabel(range)}
        summaryLine={
          data ? calendarRangeSummary(range, data.days, today) : undefined
        }
        days={days}
        today={today}
        status={status}
        headerRow={
          onShowAsWeeks ? (
            <Button
              type="button"
              size="xs"
              variant="outline"
              onClick={onShowAsWeeks}
            >
              Show as weeks
            </Button>
          ) : undefined
        }
        onClose={onClose}
        onInspect={onInspect}
      />
    </>
  );
}

/** The root's name: the sheet's title and the first crumb. */
export function calendarInspectorTitle(
  root: CalendarInspectorRoot,
  seedName: string | undefined,
) {
  switch (root.kind) {
    case "day":
      return formatCalendarDay(
        householdCalendarDate(root.day),
        "weekdayLongMonthDay",
      );
    case "range":
      return calendarRangeLabel(root.range);
    case "record":
      return seedName ?? entities[root.record.kind].label;
  }
}
