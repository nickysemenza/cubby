import {
  calendarItemKey,
  calendarSourceMatches,
  isEntityCalendarItem,
  sumCalendarDays,
  type CalendarDaySummary,
  type CalendarItem,
  type CalendarPlantingSeason,
  type CalendarRangeInput,
  type CalendarRangeOut,
  type CalendarSourceKind,
} from "@cubby/schemas/calendar";
import { CALENDAR_KIND_SPECS } from "@cubby/schemas/calendar-kind-spec";
import type { EntityRef } from "@cubby/schemas/entity";
import { fieldValueOf } from "@cubby/schemas/field-envelope";
import { cents, dollars } from "@cubby/schemas/values/money";
import {
  useQueries,
  useQueryClient,
  useSuspenseQuery,
} from "@tanstack/react-query";
import { cn } from "cn";
import { addDays } from "date-fns";
import type { ComponentProps } from "react";
import {
  type ReactNode,
  Suspense,
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { toast } from "sonner";

import {
  EventCalendarGrid,
  type EventCalendarRenderEventProps,
} from "~/domains/calendar/ui/event-calendar/event-calendar";
import type {
  CalendarEvent,
  CalendarPeriod,
  EventCalendarProposedUpdate,
  EventCalendarOccurrence,
} from "~/domains/calendar/ui/event-calendar/event-calendar-types";
import {
  mealCaptureRequest,
  projectCaptureRequest,
} from "~/entity/editing/editor-requests";
import type {
  EntityEditDialog as EntityEditDialogComponent,
  EntityEditDialogRequest,
} from "~/entity/editing/entity-edit-dialog";
import { useEntityCommands } from "~/entity/editing/use-entity-commands";
import {
  EntityDisplayImagesProvider,
  entityDisplayImageKey,
} from "~/entity/entity-media/entity-display-images";
import { prefetchEntityPreview } from "~/entity/entity-query";
import { calendar } from "~/integrations/tanstack-query/generated/domains/calendar.gen";
import { formatCalendarDay } from "~/lib/date-format";
import { useHydrated } from "~/lib/hooks/use-hydrated";
import { useIsMobile } from "~/lib/hooks/use-mobile";
import {
  HOUSEHOLD_TIMEZONE,
  householdLocalDate,
  shiftPlainDate,
} from "~/lib/household-date";
import { formatCurrency } from "~/lib/number-format";
import { formatPlainDate, parsePlainDate } from "~/lib/plain-date";
import { useHouseholdToday } from "~/lib/use-household-today";
import { MeterBar } from "~/ui/data-ink/meter-bar";
import { KeyNumbers } from "~/ui/domain/key-numbers";
import { Picker } from "~/ui/forms/picker";
import type { Icon } from "~/ui/icon";
import { ChevronLeftIcon } from "~/ui/icons/chevron-left.gen";
import { ChevronRightIcon } from "~/ui/icons/chevron-right.gen";
import { HideIcon } from "~/ui/icons/hide.gen";
import { browserOnlyLazy } from "~/ui/primitives/browser-only-lazy";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
} from "~/ui/primitives/dropdown-menu";
import { EmptyState } from "~/ui/primitives/empty-state";
import { showErrorToast } from "~/ui/primitives/error-details";
import { ErrorDisplay } from "~/ui/primitives/error-display";
import { ListLoadingSkeleton } from "~/ui/primitives/loading-skeletons";
import { QuerySection } from "~/ui/primitives/query-section";
import { FloatingInspectorLayout } from "~/ui/surfaces/floating-inspector";
import { MoreMenuTrigger } from "~/ui/surfaces/more-menu-trigger";
import { PrevNextButtons } from "~/ui/surfaces/prev-next-buttons";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

import {
  CalendarAgenda,
  offersPlanDinner,
  PlanDinnerButton,
} from "./calendar-agenda";
import {
  type CalendarDayRange,
  CalendarDayInteractionProvider,
} from "./calendar-day-interaction";
import {
  type CalendarCreatableKind,
  CalendarDayPeekBody,
  LateOverflowNotice,
} from "./calendar-day-panel";
import {
  calendarEventClass,
  calendarEventLabel,
  calendarEventStyle,
  calendarEventTitle,
  compactEventTime,
  eventColor,
} from "./calendar-event-style";
import type { CalendarKindCounts } from "./calendar-filter-bar";
import type { CalendarFilters } from "./calendar-filters";
import {
  CalendarGoogleControls,
  type CalendarGoogleOptions,
} from "./calendar-google-controls";
import type { CalendarShade } from "./calendar-heat";
import {
  CalendarDayInspector,
  CalendarOverviewPeek,
  type CalendarInspectorRoot,
  calendarInspectorTitle,
  CalendarRangeInspector,
  CalendarRecordInspector,
  findCalendarEvent,
  calendarRecordSeedName,
} from "./calendar-inspector";
import { CalendarItemPresentation } from "./calendar-item-row";
import {
  calendarItemCreateRequest,
  calendarItemPresentation,
} from "./calendar-kind-registry";
import {
  CalendarLongPeriod,
  type CalendarLongPeriodKind,
  CalendarLongPeriodPlaceholder,
  CalendarShadeControl,
} from "./calendar-long-period";
import {
  formatCalendarPeriodTitle,
  getCalendarPeriodRange,
  householdCalendarDate,
  isLongCalendarPeriod,
  shiftCalendarPeriod,
  type CalendarViewPeriod,
  scheduleMonths,
} from "./calendar-period";
import { CalendarRangeBar, calendarRangeDays } from "./calendar-range-bar";
import {
  calendarRead,
  calendarReadKey,
  type CalendarRead,
  visibleCalendarKinds,
  desktopRangeOptions,
  prefetchCalendarRead,
} from "./calendar-read";
import { CalendarSchedule } from "./calendar-schedule";
import {
  type CalendarRecordRef,
  formatCalendarRecord,
} from "./calendar-search";
import { type CalendarYearLayout, yearLayouts } from "./calendar-search";
import { defaultEventOrder } from "./event-calendar/event-calendar-lib";
import { useCalendarDayRefresh } from "./use-calendar-day-refresh";

import "./calendar.css";

const CALENDAR_ACTIVATION = {
  touchDelayMs: 350,
  touchTolerancePx: 12,
} as const;
function defaultCreateKind(source?: CalendarSourceKind): CalendarCreatableKind {
  const entity =
    source === "spending"
      ? "expense"
      : source === undefined || source === "event"
        ? "meal"
        : source;
  return entity === "planting" || entity === "shipment" || entity === "outing"
    ? "task"
    : entity;
}
const NO_EVENTS: CalendarEvent<CalendarGridDatum>[] = [];
const NO_KEYS: ReadonlySet<string> = new Set();
const ignoreEvents = () => {};
const noRail = () => null;
const GRID_PERIOD_OPTIONS = [
  { value: "week", label: "Week" },
  { value: "fortnight", label: "2 weeks" },
  { value: "4-weeks", label: "4 weeks" },
  { value: "month", label: "Month" },
] as const;
const PERIOD_OPTIONS = [
  ...GRID_PERIOD_OPTIONS,
  { value: "quarter", label: "3 months" },
  { value: "half-year", label: "6 months" },
  { value: "year", label: "Year" },
  { value: "schedule", label: "Schedule" },
] as const;
/** How a period names itself in the previous and next buttons. */
const PERIOD_NOUNS = {
  week: "week",
  fortnight: "2 weeks",
  "4-weeks": "4 weeks",
  month: "month",
  quarter: "3 months",
  "half-year": "6 months",
  year: "year",
  schedule: "month",
} satisfies Record<CalendarViewPeriod, string>;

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

/** The day and record open in the inspector. */
export interface CalendarSelection {
  day?: string;
  record?: CalendarRecordRef;
}

/** One entry of the toolbar's ⋯ menu. */
interface CalendarMenuItem {
  key: string;
  label: string;
  icon?: Icon;
  disabled?: boolean;
  onSelect: () => void;
}

type ScheduleControls = Pick<
  ComponentProps<typeof CalendarSchedule>,
  "layout" | "zoom" | "onLayoutChange" | "onZoomChange"
>;
interface UnifiedCalendarProps {
  schedule?: ScheduleControls;
  onShowEveryone?: () => void;
  period: CalendarViewPeriod;
  date?: string;
  /**
   * The inspector's day and record, when the host keeps them (the page keeps
   * them in the URL). Absent, the calendar keeps its own.
   */
  selection?: CalendarSelection;
  /** Called with only the keys that change. */
  onSelectionChange?: (patch: CalendarSelection) => void;
  /**
   * Server-side filters, already built from the URL by `buildCalendarFilters`.
   * Omitted by embedded surfaces that pin their own kinds.
   */
  filters?: CalendarFilters;
  /** The page's filter controls, given each shown kind's count. */
  filterBar?: (toolbar: { kindCounts?: CalendarKindCounts }) => ReactNode;
  /**
   * A kind set imposed by the surrounding page (the /meals calendar tab).
   * Sent to the SERVER as `kinds` rather than filtered in React: a
   * renderer-intrinsic omission has to be server-enforced, and the old
   * behaviour fetched four kinds a month to throw three away.
   */
  lockedKinds?: CalendarSourceKind[];
  /** Clears the Show filter; offered when it hides every kind. */
  onShowAllKinds?: () => void;
  /** Switches orders from Mine to Everyone; offered in empty states when Mine hides orders. */
  onShowAllOrders?: () => void;
  /** How the long periods shade their days; the host keeps it (the URL). */
  shade?: CalendarShade;
  onShadeChange?: (shade: CalendarShade) => void;
  yearLayout?: CalendarYearLayout;
  onYearLayoutChange?: (layout: CalendarYearLayout) => void;
  googleOptions?: Omit<CalendarGoogleOptions, "timed" | "eventsVisible">;
  onPeriodChange: (period: CalendarViewPeriod) => void;
  onDateChange: (date?: string) => void;
  /**
   * Period and anchor in one step, for a host whose two changes would race
   * (two navigations). Absent, the two callbacks above run in turn.
   */
  onPeriodDateChange?: (period: CalendarViewPeriod, date: string) => void;
  /** The ⋯ menu's surface-specific actions for the period being shown. */
  menuItems?: (range: {
    startDate: string;
    endDateExclusive: string;
  }) => CalendarMenuItem[];
}

/** A planting's season in the ground: a bar on the grid, not a calendar item. */
type CalendarSeasonDatum = {
  kind: "planting-season";
  season: CalendarPlantingSeason;
};
/** What a grid event carries: a calendar item, or a planting season. */
type CalendarGridDatum = CalendarItem | CalendarSeasonDatum;

/** What opening a record from the calendar needs to name it. */
type CalendarInspectTarget = Pick<CalendarItem, "kind" | "id" | "title">;

const canDropCalendarEvent = (
  update: EventCalendarProposedUpdate<CalendarGridDatum>,
) => {
  const datum = update.event.data;
  return datum !== undefined && datum.kind !== "planting-season"
    ? datum.interaction === "move"
    : false;
};

/** Within the due work group surface overdue records first. */
const LATE_PRIORITY = 1000;

// Keep true instants for ordering even though the grid places whole civil days.
function desktopEventOrder(
  a: EventCalendarOccurrence<CalendarGridDatum>,
  b: EventCalendarOccurrence<CalendarGridDatum>,
) {
  const left = a.event.data,
    right = b.event.data;
  const rank = (item: CalendarGridDatum | undefined) => {
    if (item?.kind === "event" && !item.allDay) return 0;
    if (
      (item?.kind === "task" && item.status !== "done") ||
      (item?.kind === "expense" && item.future)
    )
      return 1;
    if (item?.kind === "meal") return 2;
    return 3;
  };
  const group = rank(left) - rank(right);
  if (group) return group;
  if (
    left?.kind === "event" &&
    right?.kind === "event" &&
    left.startAt &&
    right.startAt
  ) {
    const delta = Date.parse(left.startAt) - Date.parse(right.startAt);
    if (delta) return delta;
  }
  return (
    (b.event.priority ?? 0) - (a.event.priority ?? 0) || defaultEventOrder(a, b)
  );
}

/** A delivery estimate or planned spend crossing days draws as a dashed bar. */
const DASHED_BAR =
  "bg-transparent inset-ring-0 border border-dashed border-(--ec-event-color)/70";

/**
 * An item on the grid. A late item the read rolled forward draws on that day
 * (its true dates stay on the item, for a move and its undo).
 */
const toEvent = (
  item: CalendarItem,
  today: string,
  rolled: { date: string; keys: ReadonlySet<string> },
): CalendarEvent<CalendarGridDatum> => {
  const { color, priority, dashed } =
    item.kind === "event"
      ? { color: eventColor(item), priority: 0, dashed: false }
      : calendarItemPresentation(item, today).event;
  const key = calendarItemKey(item);
  const onRolledDay = rolled.keys.has(key);
  return {
    color,
    priority: onRolledDay ? LATE_PRIORITY + priority : priority,
    className: dashed && spansDays(item) ? DASHED_BAR : undefined,
    id: key,
    title: item.kind === "event" ? calendarEventTitle(item) : item.title,
    start: householdCalendarDate(onRolledDay ? rolled.date : item.startDate),
    end: householdCalendarDate(
      onRolledDay ? shiftPlainDate(rolled.date, 1) : item.endDateExclusive,
    ),
    allDay: true,
    readOnly: item.interaction === "read-only",
    draggable: item.interaction === "move",
    data: item,
  };
};

const seasonEvent = (
  season: CalendarPlantingSeason,
): CalendarEvent<CalendarGridDatum> => ({
  id: `planting-season:${season.id}`,
  title: season.title,
  color: "var(--brand-domain-garden)",
  priority: CALENDAR_KIND_SPECS.planting.priority.value,
  start: householdCalendarDate(season.startDate),
  end: householdCalendarDate(season.endDateExclusive),
  allDay: true,
  readOnly: true,
  draggable: false,
  data: { kind: "planting-season", season },
});

const spansDays = (item: { startDate: string; endDateExclusive: string }) =>
  item.endDateExclusive !== shiftPlainDate(item.startDate, 1);

const lastDayOf = (item: { endDateExclusive: string }) =>
  formatPlainDate(addDays(parsePlainDate(item.endDateExclusive), -1));

/** Where a bar's record ends, said at the end of a row it runs past. */
function barEndHint(datum: CalendarGridDatum) {
  if (datum.kind === "planting-season" && datum.season.openEnded)
    return "No finish date";
  const end = datum.kind === "planting-season" ? datum.season : datum;
  return `to ${formatCalendarDay(lastDayOf(end), "monthDay")}`;
}

/**
 * A single-day record is its card in Week and 2 weeks, a line elsewhere. A
 * record crossing days is a tinted bar in its week's lanes, titled in every
 * row it crosses; a bar running on past the row says where it ends, and a
 * short bar's title spills into the free cells after it.
 */
function CalendarGridEvent({
  occurrence,
  segment,
  density,
}: EventCalendarRenderEventProps<CalendarGridDatum>) {
  const datum = occurrence.event.data;
  if (!datum) return occurrence.event.title;
  if (datum.kind === "event")
    return (
      <>
        {!datum.allDay && datum.startAt && (
          <span className="shrink-0 text-xs tabular-nums">
            {compactEventTime(datum.startAt)}
          </span>
        )}
        {datum.recurring && (
          <span className="shrink-0" aria-hidden>
            ↻
          </span>
        )}
        <span className="min-w-0 truncate py-0.5 text-xs">{datum.title}</span>
      </>
    );
  if (segment.lane === undefined && datum.kind !== "planting-season")
    return (
      <CalendarItemPresentation item={datum} variant={density ?? "line"} />
    );
  const spills = (segment.labelSpan ?? 0) > (segment.colSpan ?? 0);
  return (
    <span className="flex min-w-0 flex-1 items-center gap-0.5 text-2xs leading-none">
      {segment.continuesBefore && (
        <ChevronLeftIcon className="size-2.5 shrink-0" aria-hidden />
      )}
      <span
        className={cn(
          "truncate font-medium text-foreground",
          spills
            ? "w-[calc(100%*var(--ec-label-spill,1))] shrink-0"
            : "min-w-0 flex-1",
        )}
      >
        {occurrence.event.title}
      </span>
      {segment.continuesAfter && !spills && (
        <>
          <span className="hidden shrink-0 text-muted-foreground @[10rem]:inline">
            {barEndHint(datum)}
          </span>
          <ChevronRightIcon className="size-2.5 shrink-0" aria-hidden />
        </>
      )}
    </span>
  );
}

function renderGoogleEventRoot({
  occurrence,
}: EventCalendarRenderEventProps<CalendarGridDatum>) {
  const item = occurrence.event.data;
  if (item?.kind !== "event") return undefined;
  const label = calendarEventLabel(item);
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      className={calendarEventClass}
      style={calendarEventStyle(item)}
    />
  );
}

type ActivePeriod = {
  start: Date;
  end: Date;
  startDate: string;
  endDateExclusive: string;
};

/** The renderer a period paints with, picked by the period and the viewport. */
type CalendarSurface =
  | { kind: "grid"; period: CalendarPeriod }
  | { kind: "agenda"; period: CalendarPeriod }
  | { kind: "long"; period: CalendarLongPeriodKind }
  | { kind: "schedule" };

function calendarSurface(
  period: CalendarViewPeriod,
  isMobile: boolean,
): CalendarSurface {
  if (period === "schedule") return { kind: "schedule" };
  if (period === "quarter" || period === "half-year" || period === "year")
    return { kind: "long", period };
  return isMobile ? { kind: "agenda", period } : { kind: "grid", period };
}

/** Every plain date from `start` up to (not including) `endExclusive`. */
function daysBetween(start: string, endExclusive: string): string[] {
  const days: string[] = [];
  for (let day = start; day < endExclusive; day = shiftPlainDate(day, 1))
    days.push(day);
  return days;
}

/**
 * How many records each kind holds in the period, from the server's day
 * buckets. Only shown kinds are read, so only they are counted: a hidden kind
 * has no figure rather than a second read to find one.
 */
function periodKindCounts(
  data: CalendarRangeOut | undefined,
  activePeriod: Pick<ActivePeriod, "startDate" | "endDateExclusive">,
  shownKinds: readonly CalendarSourceKind[],
): CalendarKindCounts | undefined {
  if (!data) return undefined;
  const byKey = new Map(
    data.items.map((item) => [calendarItemKey(item), item]),
  );
  const seen = new Set<string>();
  const counts: CalendarKindCounts = Object.fromEntries(
    shownKinds.map((kind) => [kind, 0]),
  );
  for (const day of daysBetween(
    activePeriod.startDate,
    activePeriod.endDateExclusive,
  )) {
    for (const key of data.days[day]?.itemIds ?? []) {
      if (seen.has(key)) continue;
      seen.add(key);
      const item = byKey.get(key);
      if (!item) continue;
      const source: CalendarSourceKind =
        item.kind === "expense" || item.kind === "purchase"
          ? "spending"
          : item.kind;
      counts[source] = (counts[source] ?? 0) + 1;
    }
  }
  return counts;
}

/** The toolbar's ⋯: every action that is not a period, a kind or a person. */
function CalendarMoreMenu({ items }: { items: readonly CalendarMenuItem[] }) {
  if (items.length === 0) return null;
  return (
    <DropdownMenu>
      <MoreMenuTrigger aria-label="More calendar actions" size="icon-xs" />
      <DropdownMenuContent align="end">
        {items.map(({ key, label, icon: ItemIcon, disabled, onSelect }) => (
          <DropdownMenuItem key={key} disabled={disabled} onClick={onSelect}>
            {ItemIcon ? <ItemIcon aria-hidden /> : null}
            {label}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function UnifiedCalendar({
  period: requestedPeriod,
  date,
  selection: hostSelection,
  onSelectionChange,
  filters,
  filterBar,
  lockedKinds,
  onShowAllKinds,
  onShowAllOrders,
  onShowEveryone,
  schedule,
  shade: hostShade,
  onShadeChange,
  yearLayout = "weeks",
  onYearLayoutChange,
  googleOptions,
  onPeriodChange,
  onDateChange,
  onPeriodDateChange,
  menuItems,
}: UnifiedCalendarProps) {
  const isMobile = useIsMobile();
  const period =
    isMobile && isLongCalendarPeriod(requestedPeriod)
      ? "4-weeks"
      : requestedPeriod;
  const surface = calendarSurface(period, isMobile);
  const today = householdLocalDate();
  useHouseholdToday(today);
  useCalendarDayRefresh();
  const anchorDate = date ?? today;
  const anchor = useMemo(() => householdCalendarDate(anchorDate), [anchorDate]);
  const zoom = schedule?.zoom ?? "day";
  const activePeriod = useMemo<ActivePeriod>(() => {
    const range = getCalendarPeriodRange(anchor, period, zoom);
    return {
      start: range.activeStart,
      end: range.activeEnd,
      startDate: formatPlainDate(range.activeStart),
      endDateExclusive: formatPlainDate(range.activeEnd),
    };
  }, [anchor, period, zoom]);
  const read = useMemo(
    () =>
      calendarRead({
        period,
        anchorDate,
        today,
        filters,
        lockedKinds,
        scheduleZoom: zoom,
      }),
    [period, anchorDate, today, filters, lockedKinds, zoom],
  );
  // Query keys own date/filter scope: a new scope mounts a fresh boundary, so
  // another range never masquerades as the newly selected calendar.
  const readKey = calendarReadKey(read);
  const shownKinds = useMemo(
    () => visibleCalendarKinds(read.input, read.kind === "timeline"),
    [read],
  );

  // The inspector lives above the read's boundary, so a refetch, a new
  // period or a filter never closes it.
  const [ownSelection, setOwnSelection] = useState<CalendarSelection>({});
  const selection = onSelectionChange ? (hostSelection ?? {}) : ownSelection;
  const changeSelection = useCallback(
    (patch: CalendarSelection) => {
      if (onSelectionChange) onSelectionChange(patch);
      else setOwnSelection((previous) => ({ ...previous, ...patch }));
    },
    [onSelectionChange],
  );
  const [openRange, setOpenRange] = useState<CalendarDayRange | null>(null);
  // Titles of records opened this session, for a crumb before the record loads.
  const recordNames = useRef(new Map<string, string>());
  const queryClient = useQueryClient();

  const selectDay = useCallback(
    (day?: string) => {
      setOpenRange(null);
      changeSelection({ day, record: undefined });
    },
    [changeSelection],
  );
  const remember = useCallback(
    (item: CalendarInspectTarget): CalendarRecordRef => {
      const record = { kind: item.kind, id: item.id };
      recordNames.current.set(formatCalendarRecord(record), item.title);
      if (item.kind !== "event")
        void prefetchEntityPreview(queryClient, item.kind, item.id);
      return record;
    },
    [queryClient],
  );
  /** A record from the grid or agenda opens under its day: `Dec 11 › Meal`. */
  const inspectOnDay = useCallback(
    (item: CalendarInspectTarget, day: string | undefined) => {
      setOpenRange(null);
      changeSelection({ day, record: remember(item) });
    },
    [changeSelection, remember],
  );
  /** A record from the open panel opens as its next level. */
  const inspectInPanel = useCallback(
    (item: CalendarItem) => changeSelection({ record: remember(item) }),
    [changeSelection, remember],
  );
  const closeInspector = useCallback(() => {
    setOpenRange(null);
    changeSelection({ day: undefined, record: undefined });
  }, [changeSelection]);

  const [createRequest, setCreateRequest] =
    useState<EntityEditDialogRequest | null>(null);
  const onCreateOpenChange = useCallback((open: boolean) => {
    if (!open) setCreateRequest(null);
  }, []);
  const createOnDay = useCallback(
    (kind: CalendarCreatableKind) =>
      setCreateRequest(calendarItemCreateRequest(kind, selection.day)),
    [selection.day],
  );

  // Every surface with days opens them in the inspector; Schedule has none.
  const daysInPanel = surface.kind !== "schedule";
  const [ownShade, setOwnShade] = useState<CalendarShade>("events");
  const shade = onShadeChange ? (hostShade ?? "events") : ownShade;
  const changeShade = onShadeChange ?? setOwnShade;
  /** The range's own weeks, with its card left open over them. */
  const showRangeAsWeeks = (range: CalendarDayRange) => {
    const length = calendarRangeDays(range).length;
    const weeks = length <= 7 ? "week" : length <= 14 ? "fortnight" : "4-weeks";
    if (onPeriodDateChange) onPeriodDateChange(weeks, range.start);
    else {
      onPeriodChange(weeks);
      onDateChange(range.start);
    }
  };
  // Keep selection in the URL while hidden, without reading the detail it names.
  const inspectorRoot: CalendarInspectorRoot | null =
    onShowEveryone || !shownKinds.length || !daysInPanel
      ? null
      : openRange
        ? { kind: "range", range: openRange }
        : selection.day
          ? { kind: "day", day: selection.day }
          : selection.record
            ? { kind: "record", record: selection.record }
            : null;
  const {
    cachedRange,
    overview,
    timeline,
    recordSeedName,
    eventStatus,
    eventDetail,
  } = useCalendarSummary(
    read,
    selection.record,
    inspectorRoot?.kind === "record",
    recordNames.current,
  );
  const panelTitle = inspectorRoot
    ? calendarInspectorTitle(inspectorRoot, recordSeedName)
    : "Calendar inspector";
  const onRecordChange = useCallback(
    (record: CalendarRecordRef | undefined) => changeSelection({ record }),
    [changeSelection],
  );
  const inspectorPanel = inspectorRoot ? (
    inspectorRoot.kind === "day" ? (
      <CalendarDayInspector
        overview={read.kind === "overview"}
        day={inspectorRoot.day}
        input={read.input}
        today={today}
        record={selection.record}
        onRecordChange={onRecordChange}
        onInspect={inspectInPanel}
        onDayChange={selectDay}
        onClose={closeInspector}
        onCreate={createOnDay}
      />
    ) : inspectorRoot.kind === "range" ? (
      <CalendarRangeInspector
        overview={read.kind === "overview"}
        range={inspectorRoot.range}
        input={read.input}
        today={today}
        record={selection.record}
        onRecordChange={onRecordChange}
        onInspect={inspectInPanel}
        onClose={closeInspector}
        onShowAsWeeks={
          surface.kind === "long"
            ? () => showRangeAsWeeks(inspectorRoot.range)
            : undefined
        }
      />
    ) : (
      <CalendarRecordInspector
        status={eventStatus}
        record={inspectorRoot.record}
        seedName={recordSeedName}
        event={findCalendarEvent(
          inspectorRoot.record,
          cachedRange?.items ?? eventDetail?.data?.items,
        )}
        onClose={closeInspector}
      />
    )
  ) : null;
  // Edge-jump tracks the inspector's day cell, else the last thing clicked.
  const hostRef = useRef<HTMLDivElement>(null);
  const panelDay =
    inspectorRoot?.kind === "day" ? inspectorRoot.day : undefined;
  const selectedCell = useCallback(() => {
    const cell = panelDay
      ? hostRef.current?.querySelector(`[data-calendar-day="${panelDay}"]`)
      : null;
    return cell?.getBoundingClientRect() ?? null;
  }, [panelDay]);

  const kindCounts = useMemo(() => {
    if (read.kind === "range")
      return periodKindCounts(cachedRange, activePeriod, shownKinds);
    if (read.kind === "overview") return overview?.kindCounts;
    if (!timeline) return;
    return {
      task: shownKinds.includes("task") ? timeline.tasks.length : undefined,
      planting: shownKinds.includes("planting")
        ? timeline.plantings.length
        : undefined,
    };
  }, [activePeriod, cachedRange, read.kind, shownKinds, overview, timeline]);
  return (
    <div
      data-calendar-surface=""
      data-calendar-view={surface.kind}
      className="contents"
    >
      <Stack gap="xs">
        <CalendarToolbar
          period={period}
          anchor={anchor}
          anchorDate={anchorDate}
          activePeriod={activePeriod}
          zoom={zoom}
          today={today}
          read={read}
          shownKinds={shownKinds}
          kindCounts={kindCounts}
          days={(overview ?? cachedRange)?.days}
          isMobile={isMobile}
          surface={surface}
          shade={shade}
          changeShade={changeShade}
          yearLayout={yearLayout}
          filters={filters}
          lockedKinds={lockedKinds}
          onShowEveryone={onShowEveryone}
          googleOptions={googleOptions}
          onDateChange={onDateChange}
          onPeriodChange={onPeriodChange}
          onYearLayoutChange={onYearLayoutChange}
          menuItems={menuItems}
          filterBar={filterBar}
        />
        <FloatingInspectorLayout
          panel={inspectorPanel}
          title={panelTitle}
          onClose={closeInspector}
          selection={panelDay ? selectedCell : undefined}
        >
          <div ref={hostRef} className="flex min-w-0 flex-col gap-1">
            {shownKinds.length === 0 || onShowEveryone ? (
              <EmptyState
                size="page"
                icon={HideIcon}
                action={
                  (onShowEveryone || onShowAllKinds) && (
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={onShowEveryone ?? onShowAllKinds}
                    >
                      {onShowEveryone
                        ? "Show everyone"
                        : surface.kind === "schedule"
                          ? "Show tasks and plantings"
                          : "Show all"}
                    </Button>
                  )
                }
              >
                {onShowEveryone
                  ? "No household members selected"
                  : surface.kind === "schedule"
                    ? "Schedule only shows tasks and plantings"
                    : "All calendar categories are hidden"}
              </EmptyState>
            ) : (
              <QuerySection
                key={readKey}
                title="the calendar"
                fallback={
                  <CalendarPeriodPlaceholder
                    surface={surface}
                    adaptive={!lockedKinds}
                    anchor={anchor}
                    activePeriod={activePeriod}
                    yearLayout={yearLayout}
                  />
                }
              >
                {surface.kind === "schedule" ? (
                  schedule && (
                    <CalendarScheduleRead
                      input={read.input}
                      controls={schedule}
                      anchorDate={anchorDate}
                    />
                  )
                ) : (
                  <CalendarRangeRead
                    surface={surface}
                    input={read.input}
                    adaptive={!lockedKinds}
                    anchor={anchor}
                    activePeriod={activePeriod}
                    today={today}
                    shownKinds={shownKinds}
                    dinnersMetric={!lockedKinds && shownKinds.includes("meal")}
                    shade={shade}
                    yearLayout={yearLayout}
                    selectedDay={selection.day}
                    onSelectDay={selectDay}
                    onInspect={inspectOnDay}
                    onOpenSeason={(season) => {
                      setOpenRange(null);
                      changeSelection({
                        day: undefined,
                        record: remember({
                          kind: "planting",
                          id: season.id,
                          title: season.title,
                        }),
                      });
                    }}
                    onCreate={setCreateRequest}
                    onOpenRange={(range) => {
                      changeSelection({ day: undefined, record: undefined });
                      setOpenRange(range);
                    }}
                    onShowAllOrders={onShowAllOrders}
                    defaultCreate={defaultCreateKind(shownKinds[0])}
                  />
                )}
              </QuerySection>
            )}
          </div>
        </FloatingInspectorLayout>
      </Stack>

      {createRequest ? (
        <Suspense fallback={null}>
          <LazyEntityEditDialog
            open
            onOpenChange={onCreateOpenChange}
            request={createRequest}
          />
        </Suspense>
      ) : null}
    </div>
  );
}

function useCalendarSummary(
  read: CalendarRead,
  selectedRecord: CalendarRecordRef | undefined,
  direct: boolean,
  names: ReadonlyMap<string, string>,
) {
  // The loader can stream a range after SSR but before hydration.
  const hydrated = useHydrated();
  const [rangeQuery] = useQueries({
    queries: (read.kind === "range" ? [read.input] : []).map((input) => ({
      ...desktopRangeOptions(input),
      enabled: false,
    })),
  });
  const [overviewQuery] = useQueries({
    queries: (read.kind === "overview" ? [read.input] : []).map((input) => ({
      ...calendar.overview.queryOptions(input),
      enabled: false,
    })),
  });
  const [timelineQuery] = useQueries({
    queries: (read.kind === "timeline" ? [read.input] : []).map((input) => ({
      ...calendar.timeline.queryOptions(input),
      enabled: false,
    })),
  });
  const cachedRange = hydrated ? rangeQuery?.data : undefined;
  const overview = hydrated ? overviewQuery?.data : undefined;

  const selectedItem =
    selectedRecord &&
    overview?.items.find(
      (item) =>
        item.kind === selectedRecord.kind && item.id === selectedRecord.id,
    );
  const eventDay =
    selectedItem?.kind === "event" &&
    selectedItem.startDate < read.input.startDate
      ? read.input.startDate
      : selectedItem?.startDate;
  const [eventDetail] = useQueries({
    queries: (direct && selectedItem?.kind === "event" && eventDay
      ? [eventDay]
      : []
    ).map((startDate) =>
      calendar.detail.queryOptions({
        parent: read.input,
        startDate,
        endDateExclusive: shiftPlainDate(startDate, 1),
      }),
    ),
  });
  const recordSeedName = selectedRecord
    ? (names.get(formatCalendarRecord(selectedRecord)) ??
      selectedItem?.title ??
      calendarRecordSeedName(selectedRecord, cachedRange?.items))
    : undefined;
  const eventRead = eventDetail ?? overviewQuery ?? rangeQuery;
  const eventStatus =
    direct &&
    selectedRecord?.kind === "event" &&
    eventRead &&
    (!hydrated || !eventRead.data)
      ? eventRead.isError
        ? { kind: "error" as const, onRetry: () => void eventRead.refetch() }
        : { kind: "loading" as const }
      : undefined;
  return {
    cachedRange,
    overview,
    timeline: hydrated ? timelineQuery?.data : undefined,
    recordSeedName,
    eventDetail,
    eventStatus,
  };
}

function CalendarToolbar({
  period,
  anchor,
  anchorDate,
  activePeriod,
  zoom,
  today,
  read,
  shownKinds,
  kindCounts,
  days,
  isMobile,
  surface,
  shade,
  changeShade,
  yearLayout,
  filters,
  lockedKinds,
  onShowEveryone,
  googleOptions,
  onDateChange,
  onPeriodChange,
  onYearLayoutChange,
  menuItems,
  filterBar,
}: Pick<
  UnifiedCalendarProps,
  | "filters"
  | "lockedKinds"
  | "onShowEveryone"
  | "googleOptions"
  | "onDateChange"
  | "onPeriodChange"
  | "onYearLayoutChange"
  | "menuItems"
  | "filterBar"
> & {
  period: CalendarViewPeriod;
  anchor: Date;
  anchorDate: string;
  activePeriod: ActivePeriod;
  zoom: ScheduleControls["zoom"];
  today: string;
  read: CalendarRead;
  shownKinds: CalendarSourceKind[];
  kindCounts?: CalendarKindCounts;
  days?: ComponentProps<typeof PeriodTotals>["days"];
  isMobile: boolean;
  surface: CalendarSurface;
  shade: CalendarShade;
  changeShade: (value: CalendarShade) => void;
  yearLayout: CalendarYearLayout;
}) {
  const queryClient = useQueryClient();
  const periodTitle = formatCalendarPeriodTitle(
    period === "month" ? anchor : activePeriod.start,
    period,
    activePeriod.end,
  );
  const shiftedDate = (direction: -1 | 1) =>
    formatPlainDate(
      shiftCalendarPeriod(parsePlainDate(anchorDate), period, direction, zoom),
    );
  const shiftAnchor = (direction: -1 | 1) =>
    onDateChange(shiftedDate(direction));
  const warm = (direction: -1 | 1) => {
    if (read.kind === "range" && shownKinds.length && !onShowEveryone)
      void prefetchCalendarRead(
        queryClient,
        calendarRead({
          period,
          anchorDate: shiftedDate(direction),
          today,
          filters,
          lockedKinds,
        }),
      );
  };
  const noun =
    period === "schedule" && zoom !== "day"
      ? `${scheduleMonths[zoom]} months`
      : PERIOD_NOUNS[period];
  const toolbarRef = useRef<HTMLDivElement>(null);
  const [narrow, setNarrow] = useState(true);
  useLayoutEffect(() => {
    const host = toolbarRef.current;
    if (!host || typeof ResizeObserver === "undefined") return;
    setNarrow(host.clientWidth < 1150);
    const observer = new ResizeObserver(([entry]) => {
      if (entry) setNarrow(entry.contentRect.width < 1150);
    });
    observer.observe(host);
    return () => observer.disconnect();
  }, []);
  const compactToolbar = narrow && !isMobile && !lockedKinds;
  const periodOptions = lockedKinds
    ? GRID_PERIOD_OPTIONS
    : isMobile
      ? PERIOD_OPTIONS.filter((option) => !isLongCalendarPeriod(option.value))
      : PERIOD_OPTIONS;
  const menu = menuItems?.(activePeriod) ?? [];
  const filterControls = filterBar?.({ kindCounts });
  // One entity's calendar has a lone Filter control; it needs no second row.
  const inlineFilters = lockedKinds !== undefined && !isMobile;

  return (
    <>
      <Row
        align="center"
        wrap
        gap="xs"
        ref={toolbarRef}
        data-slot="calendar-toolbar"
        className="gap-y-1.5"
      >
        <div className="flex min-w-0 items-baseline gap-x-3 gap-y-0.5 max-md:basis-full max-md:flex-wrap">
          <h2
            data-slot="calendar-period-title"
            className="font-heading text-[15px] leading-6 font-semibold tracking-tight text-foreground-strong tabular-nums"
          >
            {periodTitle}
          </h2>
          {!onShowEveryone && shownKinds.length > 0 && days && (
            <PeriodTotals days={days} activePeriod={activePeriod} />
          )}
        </div>
        {inlineFilters && filterControls}
        <div className="flex min-w-0 flex-wrap items-center gap-1.5 md:ms-auto">
          <PrevNextButtons
            previous={{
              label: `Previous ${noun}`,
              onIntent: () => warm(-1),
              onClick: () => shiftAnchor(-1),
            }}
            next={{
              label: `Next ${noun}`,
              onIntent: () => warm(1),
              onClick: () => shiftAnchor(1),
            }}
          >
            <Button
              type="button"
              variant="outline"
              size="xs"
              className="text-xs"
              onClick={() => onDateChange(undefined)}
            >
              Today
            </Button>
          </PrevNextButtons>
          <div className={compactToolbar ? "w-28" : undefined}>
            <Picker
              mode={compactToolbar ? "choose" : "segmented"}
              compact={compactToolbar}
              label="Calendar period"
              options={periodOptions}
              value={period}
              onValueChange={(value) => {
                const next = PERIOD_OPTIONS.find(
                  (option) => option.value === value,
                );
                if (next) onPeriodChange(next.value);
              }}
            />
          </div>
          {googleOptions && (
            <CalendarGoogleControls
              options={{
                ...googleOptions,
                eventsVisible:
                  read.kind !== "timeline" &&
                  calendarSourceMatches("event", read.input),
                timed: filters?.includeTimed ?? period !== "year",
              }}
            />
          )}
          <CalendarMoreMenu items={menu} />
        </div>
      </Row>
      {(filterControls && !inlineFilters) || surface.kind === "long" ? (
        <Row align="center" wrap gap="xs">
          {!inlineFilters && filterControls}
          {surface.kind === "long" && (
            <div className="flex flex-wrap items-center gap-2 md:ms-auto">
              {period === "year" && onYearLayoutChange && (
                <Picker<CalendarYearLayout>
                  mode="segmented"
                  label="Year layout"
                  options={[
                    { value: "weeks", label: "Weeks" },
                    { value: "months", label: "Month rows" },
                    { value: "continuous", label: "Continuous" },
                  ]}
                  value={yearLayout}
                  onValueChange={(value) => {
                    const layout = yearLayouts.find((kind) => kind === value);
                    if (layout) onYearLayoutChange(layout);
                  }}
                />
              )}
              <CalendarShadeControl shade={shade} onShadeChange={changeShade} />
            </div>
          )}
        </Row>
      ) : null}
    </>
  );
}

function EmptyCalendarPeriod({
  input,
  onShowAllOrders,
}: {
  input: CalendarRangeInput;
  onShowAllOrders?: () => void;
}) {
  const filtered =
    input.kinds ||
    input.kindsExclude ||
    input.members ||
    input.membersExclude ||
    input.calendars ||
    input.calendarsExclude ||
    input.includeTimed === false ||
    input.includeRecurring === false ||
    Object.keys(input.filters ?? {}).length > 0;
  const mineOnly = !filtered && input.orders === "mine";
  return (
    <output className="text-sm text-muted-foreground">
      {filtered ? (
        "No items match these filters in this period."
      ) : mineOnly ? (
        <>
          Nothing shown in this period with orders set to Mine.
          {onShowAllOrders ? (
            <>
              {" "}
              <button
                type="button"
                className="inline-flex items-center underline hover:text-primary"
                onClick={onShowAllOrders}
              >
                Show everyone’s orders
              </button>
              .
            </>
          ) : null}
        </>
      ) : (
        "No items in this period."
      )}
    </output>
  );
}
function CalendarStatus({ refreshing }: { refreshing: boolean }) {
  return (
    <output className="sr-only" data-slot="calendar-status">
      {refreshing ? "Refreshing calendar…" : "Calendar ready"}
    </output>
  );
}

function CalendarPeriodPlaceholder({
  adaptive,
  surface,
  yearLayout,
  anchor,
  activePeriod,
}: {
  surface: CalendarSurface;
  adaptive: boolean;
  yearLayout: CalendarYearLayout;
  anchor: Date;
  activePeriod: ActivePeriod;
}) {
  switch (surface.kind) {
    case "grid":
      return (
        <div
          data-slot="calendar-grid-frame"
          className="flex min-w-0 flex-col overflow-clip rounded-sm border"
          aria-busy="true"
        >
          <EventCalendarGrid<CalendarGridDatum>
            period={surface.period}
            adaptive={adaptive}
            events={NO_EVENTS}
            date={anchor}
            timeZone={HOUSEHOLD_TIMEZONE}
            loading
            renderEvent={CalendarGridEvent}
            renderWeekRail={noRail}
            onEventsChange={ignoreEvents}
            className="border-0"
          />
        </div>
      );
    case "long":
      return (
        <CalendarLongPeriodPlaceholder
          period={surface.period}
          yearLayout={yearLayout}
          start={activePeriod.startDate}
          end={activePeriod.endDateExclusive}
        />
      );
    case "agenda":
      return <ListLoadingSkeleton label="Loading calendar…" />;
    case "schedule":
      return <ListLoadingSkeleton label="Loading schedule…" />;
  }
}

function PeriodTotals({
  days,
  activePeriod,
}: {
  days?: Record<
    string,
    Pick<CalendarDaySummary, "actualSpend" | "plannedSpend">
  >;
  activePeriod: ActivePeriod;
}) {
  if (!days) return null;
  const spend = periodSpendOf(activePeriod, days);
  if (!spend.actual && !spend.planned) return null;
  return (
    <KeyNumbers
      layout="inline"
      label="Spend this period"
      items={[
        {
          label: "recorded",
          value: formatCurrency(spend.actual),
          money: true,
        },
        ...(spend.planned
          ? [
              {
                label: "planned",
                value: formatCurrency(spend.planned),
                money: true,
                tone: "warning" as const,
              },
            ]
          : []),
      ]}
    />
  );
}

function CalendarScheduleRead({
  input,
  controls,
  anchorDate,
}: {
  input: CalendarRangeInput;
  controls: ScheduleControls;
  anchorDate: string;
}) {
  const { data, isError, error, refetch, isFetching } = useSuspenseQuery(
    calendar.timeline.queryOptions(input),
  );

  return (
    <>
      <CalendarStatus refreshing={isFetching} />
      {isError && (
        <CalendarRangeError error={error} onRetry={() => void refetch()} />
      )}
      <CalendarSchedule
        {...controls}
        anchorDate={anchorDate}
        data={data}
        window={{
          startDate: input.startDate,
          endDate: formatPlainDate(
            addDays(parsePlainDate(input.endDateExclusive), -1),
          ),
        }}
      />
    </>
  );
}

/** The first day in the range with no dinner yet, else its first day. */
const firstDayWithoutDinner = (
  range: CalendarDayRange,
  summaries: Readonly<Record<string, CalendarDaySummary>>,
) =>
  calendarRangeDays(range).find((day) => !summaries[day]?.dinnerCount) ??
  range.start;

/** One period's records on the grid, the planner or the phone agenda. */
function CalendarRangeRead(props: RangeProps) {
  return props.surface.kind === "long" ? (
    <OverviewRead {...props} period={props.surface.period} />
  ) : (
    <DetailedRead {...props} surface={props.surface} />
  );
}
type RangeProps = {
  surface: Exclude<CalendarSurface, { kind: "schedule" }>;
  input: CalendarRangeInput;
  adaptive: boolean;
  anchor: Date;
  activePeriod: ActivePeriod;
  today: string;
  shownKinds: readonly CalendarSourceKind[];
  /** The week gutter's Dinners x/7: off when meals are hidden or kinds are pinned. */
  dinnersMetric: boolean;
  shade: CalendarShade;
  yearLayout: CalendarYearLayout;
  selectedDay?: string;
  onSelectDay: (day?: string) => void;
  /** A record opened on the day it was clicked on. */
  onInspect: (item: CalendarInspectTarget, day: string | undefined) => void;
  /** A planting opened from its season bar, which belongs to no one day. */
  onOpenSeason: (season: CalendarPlantingSeason) => void;
  onCreate: (request: EntityEditDialogRequest) => void;
  onOpenRange: (range: CalendarDayRange) => void;
  onShowAllOrders?: () => void;
  /** The kind an empty agenda's "Add something" creates. */
  defaultCreate: CalendarCreatableKind;
};
function OverviewRead({
  input,
  period,
  activePeriod,
  today,
  yearLayout,
  shade,
  shownKinds,
  selectedDay,
  onSelectDay,
  onInspect,
  onOpenSeason,
  onCreate,
  onOpenRange,
  onShowAllOrders,
}: RangeProps & { period: CalendarLongPeriodKind }) {
  const { data, isError, error, refetch, isFetching } = useSuspenseQuery(
    calendar.overview.queryOptions(input),
  );
  const { items, days: summaries, plantingSeasons, rollForward } = data;
  const rolled = useMemo(
    () => ({
      date: rollForward?.date ?? "",
      keys: rollForward ? new Set(rollForward.itemIds) : NO_KEYS,
    }),
    [rollForward],
  );
  return (
    <>
      <CalendarStatus refreshing={isFetching} />
      {isError && (
        <CalendarRangeError error={error} onRetry={() => void refetch()} />
      )}
      {!Object.values(summaries).some((day) => day.itemCount > 0) &&
        !plantingSeasons?.length && (
          <EmptyCalendarPeriod
            input={input}
            onShowAllOrders={onShowAllOrders}
          />
        )}
      <LateOverflowNotice count={rollForward?.overflowCount} />
      <CalendarLongPeriod
        period={period}
        yearLayout={yearLayout}
        start={activePeriod.startDate}
        end={activePeriod.endDateExclusive}
        items={items}
        summaries={summaries}
        plantingSeasons={plantingSeasons}
        rolled={rolled}
        today={today}
        shade={shade}
        showsMeals={shownKinds.includes("meal")}
        selectedDay={selectedDay}
        onSelectDay={onSelectDay}
        onInspect={onInspect}
        onOpenSeason={onOpenSeason}
        renderPeek={(day) => (
          <CalendarOverviewPeek
            input={input}
            today={today}
            day={day}
            onOpen={(item) => onInspect(item, day)}
          />
        )}
        onNewProject={(selected) =>
          onCreate(
            projectCaptureRequest({
              date: selected.start,
              endDate: selected.end,
            }),
          )
        }
        onOpenRange={onOpenRange}
      />
    </>
  );
}
function DetailedRead({
  surface,
  input,
  adaptive,
  anchor,
  activePeriod,
  today,
  shownKinds,
  dinnersMetric,
  selectedDay,
  onSelectDay,
  onInspect,
  onCreate,
  onOpenRange,
  onShowAllOrders,
  defaultCreate,
}: RangeProps & {
  surface: Exclude<CalendarSurface, { kind: "long" | "schedule" }>;
}) {
  const { data, isError, error, refetch, isFetching } = useSuspenseQuery(
    desktopRangeOptions(input),
  );

  const { days: summaries, rollForward, plantingSeasons } = data;
  const items = data.items;
  const entityItems = useMemo(
    () => items.filter(isEntityCalendarItem),
    [items],
  );
  const imageRefs = useMemo<EntityRef[]>(
    () => [
      ...entityItems.map((item) => ({
        entityKind: item.kind,
        entityId: item.id,
      })),
      ...items.flatMap((item) =>
        item.kind === "shipment" && item.carrierId
          ? [{ entityKind: "vendor" as const, entityId: item.carrierId }]
          : [],
      ),
    ],
    [items, entityItems],
  );
  const seededImages = useMemo(
    () =>
      Object.fromEntries([
        ...entityItems.map((item) => [
          entityDisplayImageKey({ entityKind: item.kind, entityId: item.id }),
          fieldValueOf(item.source.fields.displayImages)?.[0] ?? null,
        ]),
        ...items.flatMap((item) =>
          item.kind === "shipment" && item.carrierId
            ? [
                [
                  entityDisplayImageKey({
                    entityKind: "vendor",
                    entityId: item.carrierId,
                  }),
                  item.carrierImage,
                ] as const,
              ]
            : [],
        ),
      ]),
    [items, entityItems],
  );

  const rolled = useMemo(
    () => ({
      date: rollForward?.date ?? "",
      keys: rollForward ? new Set(rollForward.itemIds) : NO_KEYS,
    }),
    [rollForward],
  );
  const sourceEvents = useMemo(
    () => [
      ...items.map((item) => toEvent(item, today, rolled)),
      ...(plantingSeasons ?? []).filter(spansDays).map(seasonEvent),
    ],
    [items, plantingSeasons, rolled, today],
  );
  // A drag shows its result until the next read replaces the events it moved.
  const [moved, setMoved] = useState<{
    source: CalendarEvent<CalendarGridDatum>[];
    events: CalendarEvent<CalendarGridDatum>[];
  } | null>(null);
  const events = moved?.source === sourceEvents ? moved.events : sourceEvents;
  const onEventsChange = useCallback(
    (next: CalendarEvent<CalendarGridDatum>[]) =>
      setMoved({ source: sourceEvents, events: next }),
    [sourceEvents],
  );

  const mealCommands = useEntityCommands("meal");
  const taskCommands = useEntityCommands("task");
  const expenseCommands = useEntityCommands("expense");

  /**
   * Writes an item's true date as `start`, keeping its length. A late item
   * drawn on Today moves from its true date, never from Today.
   */
  const moveItem = useCallback(
    (
      item: CalendarItem,
      start: string,
    ): { label: string; request: Promise<unknown> } | null => {
      if (item.kind === "meal")
        return {
          label: "Meal",
          request: mealCommands.submit({
            operation: "update",
            intent: "calendar",
            id: item.id,
            data: { date: start },
          }),
        };
      if (item.kind === "task") {
        const length = daysBetween(
          item.startDate,
          item.endDateExclusive,
        ).length;
        return {
          label: "Task",
          request: taskCommands.submit({
            operation: "update",
            intent: "schedule",
            id: item.id,
            data: {
              due: {
                start,
                end: spansDays(item) ? shiftPlainDate(start, length - 1) : null,
              },
            },
          }),
        };
      }
      if (item.kind === "expense" && item.future)
        return {
          label: "Expense",
          request: expenseCommands.submit({
            operation: "update",
            intent: "planned",
            id: item.id,
            data: { date: start },
          }),
        };
      return null;
    },
    [expenseCommands, mealCommands, taskCommands],
  );

  const persistMove = useCallback(
    (update: EventCalendarProposedUpdate<CalendarGridDatum>) => {
      const item = update.event.data;
      if (
        !item ||
        item.kind === "planting-season" ||
        item.interaction !== "move"
      )
        return false;
      const nextStart = formatPlainDate(update.start);
      if (nextStart === item.startDate) return false;
      const move = moveItem(item, nextStart);
      if (!move) return false;
      const dayName = (day: string) =>
        formatCalendarDay(householdCalendarDate(day), "monthDay");
      const undoMove = () => {
        setMoved(null);
        void moveItem(item, item.startDate)
          ?.request.then(() =>
            toast.success(
              `${move.label} moved back to ${dayName(item.startDate)}`,
            ),
          )
          .catch(showErrorToast);
      };
      void move.request
        .then(() =>
          toast.success(`${move.label} moved to ${dayName(nextStart)}`, {
            action: { label: "Undo", onClick: undoMove },
          }),
        )
        .catch((cause: unknown) => {
          showErrorToast(cause);
          setMoved(null);
        });
      return true;
    },
    [moveItem],
  );

  // Which items a day holds is the server's `days[day].itemIds`, not a span
  // comparison here — native renders the same buckets.
  const itemIncludesDay = useCallback(
    (item: CalendarItem, day: string) =>
      summaries[day]?.itemIds.includes(calendarItemKey(item)) ?? false,
    [summaries],
  );
  const showsMeals = shownKinds.includes("meal");
  const renderWeekRail = useCallback(
    (week: Date[], row: { rowIndex: number; hiddenSpans: number }) => (
      <WeekGutter
        days={week.map((day) => formatPlainDate(day))}
        label={
          surface.kind === "grid" &&
          surface.period === "week" &&
          row.rowIndex === 1
            ? "Next week"
            : `Week of ${formatCalendarDay(week[0] ?? anchor, "monthDay")}`
        }
        summaries={summaries}
        dinners={dinnersMetric}
        hiddenSpans={row.hiddenSpans}
      />
    ),
    [anchor, dinnersMetric, summaries, surface],
  );
  const lateOverflow = rollForward?.overflowCount ?? 0;
  const lateShown = adaptive ? rolled.keys.size : 0;
  const renderDayNote = useCallback(
    (date: Date) => {
      const day = formatPlainDate(date);
      if (!((!adaptive && lateOverflow) || lateShown) || day !== rolled.date)
        return null;
      return (
        <button
          type="button"
          className="flex h-5 shrink-0 cursor-pointer items-center rounded-sm px-1 text-start text-2xs font-medium text-urgency outline-none hover:bg-urgency-surface focus-visible:ring-2 focus-visible:ring-primary"
          onClick={(event) => {
            event.stopPropagation();
            onSelectDay(day);
          }}
        >
          {lateShown ? `${lateShown} late` : null}
          {!adaptive && lateOverflow ? ` +${lateOverflow} more late` : null}
        </button>
      );
    },
    [adaptive, lateOverflow, lateShown, onSelectDay, rolled.date],
  );
  const planDinner = useCallback(
    (day: string) =>
      onCreate(mealCaptureRequest({ date: day, mealType: "dinner" })),
    [onCreate],
  );
  const renderDaySlot = useCallback(
    (date: Date) => {
      const day = formatPlainDate(date);
      if (!showsMeals || !offersPlanDinner(day, today, summaries[day]))
        return null;
      return <PlanDinnerButton compact onClick={() => planDinner(day)} />;
    },
    [planDinner, showsMeals, summaries, today],
  );

  // The grid's days, for keys, peek and range drag.
  const gridDays = useMemo(
    () => daysBetween(input.startDate, input.endDateExclusive),
    [input.endDateExclusive, input.startDate],
  );
  const [range, setRange] = useState<CalendarDayRange | null>(null);
  const itemsOn = useCallback(
    (day: string) => items.filter((item) => itemIncludesDay(item, day)),
    [itemIncludesDay, items],
  );
  const renderPeek = useCallback(
    (day: string) => {
      const summary = summaries[day];
      return summary ? (
        <CalendarDayPeekBody
          lateOverflow={rolled.date === day ? lateOverflow : undefined}
          items={itemsOn(day)}
          summary={summary}
          today={today}
          ordersMine={input.orders === "mine"}
          onOpen={(item) => onInspect(item, day)}
        />
      ) : null;
    },
    [
      input.orders,
      itemsOn,
      lateOverflow,
      rolled.date,
      onInspect,
      summaries,
      today,
    ],
  );

  return (
    <EntityDisplayImagesProvider refs={imageRefs} seeded={seededImages}>
      <CalendarStatus refreshing={isFetching} />
      {isError && (
        <CalendarRangeError error={error} onRetry={() => void refetch()} />
      )}
      {adaptive && <LateOverflowNotice count={lateOverflow} />}
      {surface.kind !== "agenda" &&
        !items.length &&
        !plantingSeasons?.length && (
          <EmptyCalendarPeriod
            input={input}
            onShowAllOrders={onShowAllOrders}
          />
        )}
      {surface.kind === "agenda" ? (
        <CalendarAgenda
          items={items}
          includesDay={itemIncludesDay}
          // Week runs on into the next week, as its grid does.
          range={
            surface.period === "week"
              ? {
                  startDate: activePeriod.startDate,
                  endDateExclusive: input.endDateExclusive,
                }
              : activePeriod
          }
          today={today}
          summaries={summaries}
          lateKeys={rolled.keys}
          lateOverflow={lateOverflow}
          showAllDays={
            surface.period !== "month" && surface.period !== "4-weeks"
          }
          ordersMine={input.orders === "mine"}
          onPlanDinner={showsMeals ? planDinner : undefined}
          onDayClick={onSelectDay}
          onInspect={onInspect}
          emptyMessage={
            <Description>
              {input.orders === "mine" ? (
                <>
                  Nothing shown this {PERIOD_NOUNS[surface.period]} with orders
                  set to Mine.{" "}
                  {onShowAllOrders ? (
                    <>
                      <button
                        type="button"
                        className="inline-flex min-h-11 items-center underline hover:text-primary md:min-h-0"
                        onClick={onShowAllOrders}
                      >
                        Show everyone’s orders
                      </button>
                      {" or "}
                    </>
                  ) : null}
                  <button
                    type="button"
                    className="inline-flex min-h-11 items-center underline hover:text-primary md:min-h-0"
                    onClick={() =>
                      onCreate(calendarItemCreateRequest(defaultCreate))
                    }
                  >
                    {onShowAllOrders ? "add something" : "Add something"}
                  </button>
                  .
                </>
              ) : (
                <>
                  Nothing planned this {PERIOD_NOUNS[surface.period]}.{" "}
                  <button
                    type="button"
                    className="inline-flex min-h-11 items-center underline hover:text-primary md:min-h-0"
                    onClick={() =>
                      onCreate(calendarItemCreateRequest(defaultCreate))
                    }
                  >
                    Add something
                  </button>
                  .
                </>
              )}
            </Description>
          }
        />
      ) : (
        <CalendarDayInteractionProvider
          days={gridDays}
          today={today}
          selectedDay={selectedDay}
          onSelectDay={onSelectDay}
          range={range}
          onRangeChange={setRange}
          renderPeek={renderPeek}
        >
          {/* Dates, headers and the gutter match the placeholder grid. */}
          <div
            data-slot="calendar-grid-frame"
            className="flex min-w-0 flex-col overflow-clip rounded-sm border"
          >
            <EventCalendarGrid<CalendarGridDatum>
              period={surface.period}
              adaptive={adaptive}
              eventOrder={adaptive ? desktopEventOrder : undefined}
              events={events}
              date={anchor}
              timeZone={HOUSEHOLD_TIMEZONE}
              activation={CALENDAR_ACTIVATION}
              renderEvent={CalendarGridEvent}
              renderEventRoot={renderGoogleEventRoot}
              renderWeekRail={renderWeekRail}
              renderDayNote={renderDayNote}
              renderDaySlot={renderDaySlot}
              onEventsChange={onEventsChange}
              onEventClick={(occurrence, segment) => {
                const datum = occurrence.event.data;
                if (!datum) return;
                onInspect(
                  datum.kind === "planting-season"
                    ? {
                        kind: "planting",
                        id: datum.season.id,
                        title: datum.season.title,
                      }
                    : datum,
                  formatPlainDate(segment.day),
                );
              }}
              onEventUpdate={persistMove}
              canDropEvent={canDropCalendarEvent}
              onSlotClick={(slot) => onSelectDay(formatPlainDate(slot.date))}
              className="border-0"
            />
          </div>
          {range ? (
            <CalendarRangeBar
              range={range}
              summaries={summaries}
              today={today}
              onPlanMeals={
                showsMeals
                  ? () => {
                      onCreate(
                        mealCaptureRequest({
                          date: firstDayWithoutDinner(range, summaries),
                          mealType: "dinner",
                        }),
                      );
                    }
                  : undefined
              }
              onNewProject={() =>
                onCreate(
                  projectCaptureRequest({
                    date: range.start,
                    endDate: range.end,
                  }),
                )
              }
              onOpenAsList={() => {
                setRange(null);
                onOpenRange(range);
              }}
              onClear={() => setRange(null)}
            />
          ) : null}
        </CalendarDayInteractionProvider>
      )}
    </EntityDisplayImagesProvider>
  );
}

const periodSpendOf = (
  period: ActivePeriod,
  summaries: Record<
    string,
    Pick<CalendarDaySummary, "actualSpend" | "plannedSpend">
  >,
) => {
  let actual = 0,
    planned = 0;
  for (const day of daysBetween(period.startDate, period.endDateExclusive)) {
    actual += cents(summaries[day]?.actualSpend ?? 0);
    planned += cents(summaries[day]?.plannedSpend ?? 0);
  }
  return { actual: dollars(actual), planned: dollars(planned) };
};

/** One figure in the week gutter: its label, then the value in SF Mono. */
function GutterFigure({
  label,
  children,
  className,
}: {
  label: string;
  children: ReactNode;
  className?: string;
}) {
  return (
    <div className="flex min-w-0 flex-wrap items-baseline justify-between gap-x-1">
      <dt className="truncate">{label}</dt>
      <dd
        className={cn(
          "ms-auto max-w-full font-mono text-xs [overflow-wrap:anywhere] text-foreground tabular-nums",
          className,
        )}
      >
        {children}
      </dd>
    </div>
  );
}

/**
 * A week row's totals from the server's day summaries: spent, planned,
 * dinners planned out of seven (unslotted meals said, never guessed into
 * dinners), open tasks, and the spans the row had no lane for.
 */
function WeekGutter({
  days,
  label,
  summaries,
  dinners,
  hiddenSpans,
}: {
  days: readonly string[];
  label: string;
  summaries: Record<string, CalendarDaySummary>;
  /** Show Dinners x/7. */
  dinners: boolean;
  hiddenSpans: number;
}) {
  const total = sumCalendarDays(
    days.flatMap((day) => {
      const summary = summaries[day];
      return summary ? [summary] : [];
    }),
  );
  const money = (amount: number) =>
    formatCurrency(amount, 2, { fixedCents: true });
  return (
    <div className="flex min-w-0 flex-col text-2xs leading-4 text-muted-foreground">
      <span className="truncate text-[11px] leading-4 font-semibold text-foreground-strong">
        {label}
      </span>
      <dl className="flex min-w-0 flex-col">
        {total.actualSpend !== 0 && (
          <GutterFigure label="Spent">{money(total.actualSpend)}</GutterFigure>
        )}
        {total.plannedSpend !== 0 && (
          <GutterFigure label="Planned" className="text-warning-ink">
            {money(total.plannedSpend)}
          </GutterFigure>
        )}
        {dinners && (
          <div className="flex min-w-0 flex-col">
            <GutterFigure label="Dinners">
              {total.dinnerDays}/{days.length}
            </GutterFigure>
            <MeterBar
              value={total.dinnerDays}
              max={days.length}
              size="xs"
              className="min-w-0"
              color="var(--brand-domain-cook)"
            />
            {total.unslottedMealCount > 0 && (
              <span className="text-end">
                {total.unslottedMealCount} unslotted
              </span>
            )}
          </div>
        )}
        {total.openTaskCount > 0 && (
          <GutterFigure label="Open tasks">{total.openTaskCount}</GutterFigure>
        )}
      </dl>
      {hiddenSpans > 0 && (
        <span className="font-medium">+{hiddenSpans} ongoing</span>
      )}
    </div>
  );
}

function CalendarRangeError({
  error,
  onRetry,
}: {
  error: unknown;
  onRetry: () => void;
}) {
  return (
    <ErrorDisplay
      error={error}
      title="the calendar"
      onRetry={onRetry}
      className="border border-destructive/40 bg-destructive/5 px-2 py-2 md:px-3 md:py-1.5"
    />
  );
}
