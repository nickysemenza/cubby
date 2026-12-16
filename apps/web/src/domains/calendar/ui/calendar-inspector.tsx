import {
  calendarItemKey,
  type CalendarDaySummary,
  type CalendarItem,
  type CalendarEventItem,
  type CalendarRangeInput,
} from "@cubby/schemas/calendar";
import { countLabel } from "@cubby/shared/pluralize";
import { useQueries, useQuery } from "@tanstack/react-query";
import {
  type ComponentProps,
  Suspense,
  useLayoutEffect,
  useMemo,
  useRef,
} from "react";

import type { CalendarDayRange } from "~/domains/calendar/ui/calendar-day-interaction";
import {
  CalendarDayPanel,
  CalendarDayPeekBody,
  type CalendarCreatableKind,
  type CalendarPanelStatus,
  CalendarRangePanel,
} from "~/domains/calendar/ui/calendar-day-panel";
import {
  calendarColor,
  eventTime,
  googleEventUrl,
} from "~/domains/calendar/ui/calendar-event-style";
import { householdCalendarDate } from "~/domains/calendar/ui/calendar-period";
import {
  calendarRangeDays,
  calendarRangeLabel,
  calendarRangeSummary,
} from "~/domains/calendar/ui/calendar-range-bar";
import {
  type CalendarRecordRef,
  formatCalendarRecord,
} from "~/domains/calendar/ui/calendar-search";
import { itemSpanLabel } from "~/domains/calendar/ui/calendar-span";
import { useCachedHouseholdMembers } from "~/entity/components/member-full-name";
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
import { SidePanel } from "~/ui/surfaces/side-panel";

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

function EventDetail({
  item,
  onClose,
}: {
  item: CalendarEventItem;
  onClose?: () => void;
}) {
  const members = useCachedHouseholdMembers();
  const date = formatCalendarDay(item.startDate, "weekdayLongMonthDay");
  const timing =
    item.allDay || !item.startAt
      ? "All day"
      : [eventTime(item.startAt), item.endAt ? eventTime(item.endAt) : null]
          .filter(Boolean)
          .join(" – ");
  const url = googleEventUrl(item.htmlLink);
  return (
    <SidePanel label={item.title} title={item.title} onClose={onClose}>
      <div className="flex flex-col gap-3 px-4 py-3 text-sm">
        <p>
          {itemSpanLabel(item) ?? date} · {timing}
        </p>
        {item.location && (
          <p className="break-words text-muted-foreground">{item.location}</p>
        )}
        {item.recurring && (
          <p className="text-xs text-muted-foreground">↻ Recurring event</p>
        )}
        <ul aria-label="Calendars" className="flex flex-wrap gap-1.5">
          {item.calendars.map((source) => (
            <li
              key={source.id}
              className="inline-flex items-center gap-1.5 rounded-chip border px-2 py-0.5 text-xs"
            >
              <span
                aria-hidden
                className="size-2 rounded-full"
                style={{ backgroundColor: calendarColor(source.color) }}
              />
              <span>
                {source.name} ·{" "}
                {source.memberId
                  ? (members.find(
                      (member) => member.shortcode === source.memberId,
                    )?.label ?? "Member")
                  : "Shared"}
              </span>
            </li>
          ))}
        </ul>
        {url && (
          <a
            href={url}
            target="_blank"
            rel="noopener noreferrer"
            className="self-start text-primary underline"
          >
            Open in Google Calendar ↗
          </a>
        )}
      </div>
    </SidePanel>
  );
}

export const findCalendarEvent = (
  record: CalendarRecordRef | undefined,
  items?: readonly CalendarItem[],
) =>
  record?.kind === "event"
    ? items?.find(
        (item): item is CalendarEventItem =>
          item.kind === "event" && item.id === record.id,
      )
    : undefined;

/** One record, as the inspector shows it at any level. */
export function CalendarRecordInspector({
  record,
  seedName,
  event,
  status,
  onClose,
}: {
  record: CalendarRecordRef;
  seedName?: string;
  event?: CalendarEventItem;
  status?: CalendarPanelStatus;
  onClose?: () => void;
}) {
  if (record.kind === "event")
    return event ? (
      <EventDetail item={event} onClose={onClose} />
    ) : (
      <SidePanel title={seedName ?? "Event"} label="Event" onClose={onClose}>
        <p className="p-4 text-sm text-muted-foreground">
          {status?.kind === "loading" ? (
            <output>Loading event…</output>
          ) : status?.kind === "error" ? (
            <Button onClick={status.onRetry}>Retry loading event</Button>
          ) : (
            "Event details are unavailable."
          )}
        </p>
      </SidePanel>
    );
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
  event,
  status,
  onRecordChange,
}: {
  record?: CalendarRecordRef;
  seedName: string | undefined;
  event?: CalendarEventItem;
  status?: CalendarPanelStatus;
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
  const latest = useRef({
    record,
    seedName,
    event,
    status,
    onRecordChange,
    close,
  });
  latest.current = { record, seedName, event, status, onRecordChange, close };

  useLayoutEffect(() => {
    if (!drill) return;
    const was = previousFirst.current;
    previousFirst.current = firstKey;
    const {
      record: target,
      seedName: name,
      event: selectedEvent,
      close: closeAll,
    } = latest.current;
    if (wanted !== applied.current) {
      // The URL moved: the stack follows.
      applied.current = wanted;
      if (target && firstKey !== wanted) {
        drill.clear();
        drill.push({
          key: recordDrillKey(target),
          title:
            name ??
            (target.kind === "event" ? "Event" : entities[target.kind].label),
          content: (
            <CalendarRecordInspector
              record={target}
              seedName={name}
              event={selectedEvent}
              status={latest.current.status}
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
  const appliedEvent = useRef(event);
  const appliedStatus = useRef(status?.kind);
  const depth = drill?.stack.length ?? 0;
  useLayoutEffect(() => {
    const {
      record: target,
      seedName: name,
      event: selectedEvent,
      close: closeAll,
    } = latest.current;
    if (!drill || !target || depth !== 1) return;
    const title = name ?? (target.kind === "event" ? "Event" : undefined);
    if (!title) return;
    if (
      firstKey !== wanted ||
      (firstTitle === title &&
        appliedEvent.current === selectedEvent &&
        appliedStatus.current === status?.kind)
    )
      return;
    appliedStatus.current = status?.kind;
    appliedEvent.current = selectedEvent;
    drill.push({
      key: recordDrillKey(target),
      title,
      content: (
        <CalendarRecordInspector
          record={target}
          seedName={name}
          event={selectedEvent}
          status={latest.current.status}
          onClose={closeAll}
        />
      ),
    });
  }, [
    depth,
    drill,
    event,
    firstKey,
    firstTitle,
    seedName,
    status?.kind,
    wanted,
  ]);

  return <span ref={anchor} hidden />;
}

/**
 * The read a panel's days come from. Under a detailed grid: the calendar's own
 * read when the days fall inside it (one cache entry, no second request), else
 * a read of just those days. Under an overview (`overview`): `calendar.detail`
 * for days inside its window, which keeps the overview's filters, roll-forward
 * day and late cap; the overview itself holds no records to reuse. Days outside
 * either window read on their own, rolling late items onto today when they
 * hold it, as the grid's read does.
 */
function usePanelRead(
  input: CalendarRangeInput,
  start: string,
  endExclusive: string,
  today: string,
  overview = false,
) {
  const inside =
    start >= input.startDate && endExclusive <= input.endDateExclusive;
  const scoped = overview && inside;
  const rangeInput = useMemo<CalendarRangeInput>(() => {
    if (inside) return input;
    const { rollForwardTo: _rolled, ...rest } = input;
    return {
      ...rest,
      startDate: start,
      endDateExclusive: endExclusive,
      ...(start <= today && today < endExclusive
        ? { rollForwardTo: today }
        : {}),
    };
  }, [endExclusive, input, inside, start, today]);
  // Validate only the operation we use. A day reached by stepping beyond
  // the parent is a valid standalone read but an invalid detail window.
  const [range] = useQueries({
    queries: (scoped ? [] : [rangeInput]).map((value) =>
      calendar.range.queryOptions(value),
    ),
  });
  const [detail] = useQueries({
    queries: (scoped ? [input] : []).map((parent) =>
      calendar.detail.queryOptions({
        parent,
        startDate: start,
        endDateExclusive: endExclusive,
      }),
    ),
  });
  const query = detail ?? range;
  if (!query) throw new Error("Missing calendar panel query");
  const status: CalendarPanelStatus =
    query.isError && !query.data
      ? { kind: "error", onRetry: () => void query.refetch() }
      : query.data
        ? { kind: "ready" }
        : { kind: "loading" };
  return { data: query.data, status };
}

/** The items whose server buckets put them on `day`. */
function itemsOnDay(
  items: readonly CalendarItem[],
  summary: CalendarDaySummary | undefined,
): CalendarItem[] {
  if (!summary) return [];
  const keys = new Set(summary.itemIds);
  return items.filter((item) => keys.has(calendarItemKey(item)));
}

interface CalendarPanelSelection {
  record?: CalendarRecordRef;
  onRecordChange: (record: CalendarRecordRef | undefined) => void;
  onInspect: (item: CalendarItem) => void;
}

/** The inspector's day: reads the day, lists it, drills into its records. */
export function CalendarDayInspector({
  day,
  input,
  today,
  overview,
  record,
  onRecordChange,
  onInspect,
  onDayChange,
  onClose,
  onCreate,
}: CalendarPanelSelection & {
  day: string;
  /** The grid's read input; under an overview, the overview's. */
  input: CalendarRangeInput;
  today: string;
  /** `input` is a `calendar.overview` read: days inside it read in detail. */
  overview?: boolean;
  onDayChange: (day: string) => void;
  onClose: () => void;
  onCreate: (kind: CalendarCreatableKind) => void;
}) {
  const { data, status } = usePanelRead(
    input,
    day,
    shiftPlainDate(day, 1),
    today,
    overview,
  );
  const summary = data?.days[day];
  const items = useMemo(
    () => (data ? itemsOnDay(data.items, summary) : []),
    [data, summary],
  );
  const drill = useCalendarRecordDrill({
    record,
    seedName: record ? calendarRecordSeedName(record, data?.items) : undefined,
    status,
    event: findCalendarEvent(record, data?.items),
    onRecordChange,
  });
  return (
    <>
      {drill}
      <CalendarDayPanel
        lateOverflow={
          data?.rollForward?.date === day
            ? data.rollForward.overflowCount
            : undefined
        }
        day={day}
        items={items}
        summary={summary ?? EMPTY_DAY_SUMMARY}
        today={today}
        status={status}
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
  overview,
  record,
  onRecordChange,
  onInspect,
  onClose,
  onShowAsWeeks,
}: CalendarPanelSelection & {
  range: CalendarDayRange;
  /** The grid's read input; under an overview, the overview's. */
  input: CalendarRangeInput;
  today: string;
  /** `input` is a `calendar.overview` read: days inside it read in detail. */
  overview?: boolean;
  onClose: () => void;
  /** Long periods: step into the range's own weeks, keeping this card open. */
  onShowAsWeeks?: () => void;
}) {
  const read = usePanelRead(
    input,
    range.start,
    shiftPlainDate(range.end, 1),
    today,
    overview,
  );
  const rangeDays = useMemo(() => calendarRangeDays(range), [range]);
  const { data, status } = read;
  const days = useMemo(
    () =>
      rangeDays.map((day) => ({
        day,
        items: data ? itemsOnDay(data.items, data.days[day]) : [],
      })),
    [data, rangeDays],
  );
  const drill = useCalendarRecordDrill({
    record,
    seedName: record ? calendarRecordSeedName(record, data?.items) : undefined,
    status,
    event: findCalendarEvent(record, data?.items),
    onRecordChange,
  });
  return (
    <>
      {drill}
      <CalendarRangePanel
        lateOverflow={
          data?.rollForward && rangeDays.includes(data.rollForward.date)
            ? data.rollForward.overflowCount
            : undefined
        }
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

/**
 * The Space peek over an overview's day: the day's records read in detail
 * under the overview's rules, opened on intent rather than on hover. Until
 * they arrive it says what the overview already knows, and never shows another
 * day's records as this one's.
 */
export function CalendarOverviewPeek({
  input,
  day,
  today,
  onOpen,
}: {
  /** The overview's read input. */
  input: CalendarRangeInput;
  day: string;
  today: string;
  onOpen: (item: CalendarItem) => void;
}) {
  const { data, status } = usePanelRead(
    input,
    day,
    shiftPlainDate(day, 1),
    today,
    true,
  );
  // The overview the grid drew from, already in the cache: never fetched here.
  const { data: overview } = useQuery({
    ...calendar.overview.queryOptions(input),
    enabled: false,
  });
  const summary = data?.days[day];
  const items = useMemo(
    () => (summary && data ? itemsOnDay(data.items, summary) : null),
    [data, summary],
  );
  if (items && summary)
    return (
      <CalendarDayPeekBody
        lateOverflow={
          data?.rollForward?.date === day
            ? data.rollForward.overflowCount
            : undefined
        }
        items={items}
        summary={summary}
        today={today}
        onOpen={onOpen}
      />
    );
  const known = overview?.days[day];
  return (
    <output
      aria-live="polite"
      className="flex flex-col items-start gap-1 text-xs text-muted-foreground"
    >
      {status.kind === "error" ? (
        <>
          <span>This day’s records could not load.</span>
          <Button
            type="button"
            size="xs"
            variant="outline"
            onClick={status.onRetry}
          >
            Try again
          </Button>
        </>
      ) : known ? (
        `${countLabel(known.itemCount, "record")}. Loading the list…`
      ) : (
        "Loading the day…"
      )}
    </output>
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
      return (
        seedName ??
        (root.record.kind === "event"
          ? "Event"
          : entities[root.record.kind].label)
      );
  }
}
