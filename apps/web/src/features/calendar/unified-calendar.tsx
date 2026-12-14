import {
  calendarItemKey,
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
import { includeExcludeValues } from "@cubby/schemas/filter-sentinel-fields";
import {
  useQuery,
  useQueryClient,
  useSuspenseQuery,
} from "@tanstack/react-query";
import { CatchBoundary } from "@tanstack/react-router";
import { cn } from "cn";
import { addDays } from "date-fns";
import type { ComponentProps } from "react";
import {
  type ReactNode,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { toast } from "sonner";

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
import {
  EventCalendarGrid,
  type EventCalendarRenderEventProps,
} from "~/features/calendar/event-calendar/event-calendar";
import type {
  CalendarEvent,
  CalendarPeriod,
  EventCalendarProposedUpdate,
} from "~/features/calendar/event-calendar/event-calendar-types";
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
} from "./calendar-day-panel";
import {
  calendarEventClass,
  calendarEventLabel,
  calendarEventStyle,
  calendarEventTitle,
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
} from "./calendar-period";
import { CalendarRangeBar, calendarRangeDays } from "./calendar-range-bar";
import {
  calendarRead,
  calendarReadKey,
  type CalendarRead,
  prefetchCalendarRead,
} from "./calendar-read";
import { CalendarSchedule } from "./calendar-schedule";
import {
  calendarKinds,
  type CalendarRecordRef,
  formatCalendarRecord,
} from "./calendar-search";
import { type CalendarYearLayout, yearLayouts } from "./calendar-search";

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
  return entity === "planting" || entity === "shipment" ? "task" : entity;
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

interface UnifiedCalendarProps {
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
  /** How the long periods shade their days; the host keeps it (the URL). */
  shade?: CalendarShade;
  onShadeChange?: (shade: CalendarShade) => void;
  yearLayout?: CalendarYearLayout;
  onYearLayoutChange?: (layout: CalendarYearLayout) => void;
  googleOptions?: Omit<CalendarGoogleOptions, "timed">;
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

/** Late records the read rolled onto Today list before the day's own. */
const LATE_PRIORITY = 1000;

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
      <span className="min-w-0 truncate py-0.5 text-xs">
        {occurrence.event.title}
      </span>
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

/** The neighbouring periods load once this one has, so stepping is instant. */
function usePrefetchNeighbours(neighbours: readonly CalendarRead[]) {
  const queryClient = useQueryClient();
  useEffect(() => {
    for (const read of neighbours) void prefetchCalendarRead(queryClient, read);
  }, [neighbours, queryClient]);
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
  const anchorDate = date ?? today;
  const anchor = useMemo(() => householdCalendarDate(anchorDate), [anchorDate]);
  const activePeriod = useMemo<ActivePeriod>(() => {
    const range = getCalendarPeriodRange(anchor, period);
    return {
      start: range.activeStart,
      end: range.activeEnd,
      startDate: formatPlainDate(range.activeStart),
      endDateExclusive: formatPlainDate(range.activeEnd),
    };
  }, [anchor, period]);
  // Schedule draws only Tasks and Plantings, so a Show filter naming
  // neither hides everything there.
  const shownKinds = useMemo(
    () =>
      (
        lockedKinds ??
        includeExcludeValues(
          calendarKinds,
          filters?.kinds,
          filters?.kindsExclude,
        )
      ).filter(
        (kind) =>
          surface.kind !== "schedule" || kind === "task" || kind === "planting",
      ),
    [filters, lockedKinds, surface.kind],
  );
  const read = useMemo(
    () => calendarRead({ period, anchorDate, today, filters, lockedKinds }),
    [period, anchorDate, today, filters, lockedKinds],
  );
  const neighbours = useMemo(
    () =>
      ([-1, 1] as const).map((direction) =>
        calendarRead({
          period,
          anchorDate: formatPlainDate(
            shiftCalendarPeriod(parsePlainDate(anchorDate), period, direction),
          ),
          today,
          filters,
          lockedKinds,
        }),
      ),
    [anchorDate, filters, lockedKinds, period, today],
  );
  // Query keys own date/filter scope: a new scope mounts a fresh boundary, so
  // another range never masquerades as the newly selected calendar.
  const readKey = calendarReadKey(read);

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
  const inspectorRoot: CalendarInspectorRoot | null = openRange
    ? { kind: "range", range: openRange }
    : selection.day && daysInPanel
      ? { kind: "day", day: selection.day }
      : selection.record
        ? { kind: "record", record: selection.record }
        : null;
  // The loader can stream a range after SSR but before hydration.
  const hydrated = useHydrated();
  const rangeQuery = useQuery({
    ...calendar.range.queryOptions(read.input),
    enabled: false,
  });
  const cachedRange = hydrated ? rangeQuery.data : undefined;
  const recordSeedName = selection.record
    ? (recordNames.current.get(formatCalendarRecord(selection.record)) ??
      calendarRecordSeedName(selection.record, cachedRange?.items))
    : undefined;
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
        record={inspectorRoot.record}
        seedName={recordSeedName}
        event={findCalendarEvent(inspectorRoot.record, cachedRange?.items)}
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

  const kindCounts = useMemo(
    () =>
      read.kind === "range"
        ? periodKindCounts(cachedRange, activePeriod, shownKinds)
        : undefined,
    [activePeriod, cachedRange, read.kind, shownKinds],
  );
  const periodTitle = formatCalendarPeriodTitle(
    period === "month" ? anchor : activePeriod.start,
    period,
    activePeriod.end,
  );
  const shiftAnchor = (direction: -1 | 1) =>
    onDateChange(
      formatPlainDate(
        shiftCalendarPeriod(parsePlainDate(anchorDate), period, direction),
      ),
    );
  const periodOptions = lockedKinds
    ? GRID_PERIOD_OPTIONS
    : isMobile
      ? PERIOD_OPTIONS.filter((option) => !isLongCalendarPeriod(option.value))
      : PERIOD_OPTIONS;
  const menu = menuItems?.(activePeriod) ?? [];
  const filterControls = filterBar?.({ kindCounts });

  return (
    <div
      data-calendar-surface=""
      data-calendar-view={surface.kind}
      className="contents"
    >
      <Stack gap="xs">
        <Row
          align="center"
          wrap
          gap="xs"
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
            {surface.kind !== "schedule" && (
              <CalendarPeriodTotals
                key={readKey}
                input={read.input}
                activePeriod={activePeriod}
              />
            )}
          </div>
          <div className="flex min-w-0 flex-wrap items-center gap-1.5 md:ms-auto">
            <PrevNextButtons
              previous={{
                label: `Previous ${PERIOD_NOUNS[period]}`,
                onClick: () => shiftAnchor(-1),
              }}
              next={{
                label: `Next ${PERIOD_NOUNS[period]}`,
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
            <Picker
              mode="segmented"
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
            {googleOptions && (
              <CalendarGoogleControls
                options={{
                  ...googleOptions,
                  timed: filters?.includeTimed ?? period !== "year",
                }}
              />
            )}
            <CalendarMoreMenu items={menu} />
          </div>
        </Row>
        {filterControls || surface.kind === "long" ? (
          <Row align="center" wrap gap="xs">
            {filterControls}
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
            {surface.kind === "long" ? (
              <CalendarShadeControl shade={shade} onShadeChange={changeShade} />
            ) : null}
          </Row>
        ) : null}

        <FloatingInspectorLayout
          panel={inspectorPanel}
          title={panelTitle}
          onClose={closeInspector}
          selection={panelDay ? selectedCell : undefined}
        >
          <div ref={hostRef} className="flex min-w-0 flex-col gap-1">
            {shownKinds.length === 0 ? (
              <EmptyState
                size="page"
                icon={HideIcon}
                action={
                  onShowAllKinds && (
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={onShowAllKinds}
                    >
                      Show all
                    </Button>
                  )
                }
              >
                Every kind is hidden
              </EmptyState>
            ) : (
              <QuerySection
                key={readKey}
                title="the calendar"
                fallback={
                  <CalendarPeriodPlaceholder
                    surface={surface}
                    anchor={anchor}
                    activePeriod={activePeriod}
                    yearLayout={yearLayout}
                  />
                }
              >
                {surface.kind === "schedule" ? (
                  <CalendarScheduleRead
                    input={read.input}
                    neighbours={neighbours}
                  />
                ) : (
                  <CalendarRangeRead
                    surface={surface}
                    input={read.input}
                    neighbours={neighbours}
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

/** Each surface's own frame while its period streams, never another period's records. */
function CalendarPeriodPlaceholder({
  surface,
  yearLayout,
  anchor,
  activePeriod,
}: {
  surface: CalendarSurface;
  yearLayout: CalendarYearLayout;
  anchor: Date;
  activePeriod: ActivePeriod;
}) {
  switch (surface.kind) {
    case "grid":
      return (
        <div
          data-slot="calendar-grid-frame"
          className="flex min-w-0 flex-col overflow-hidden rounded-sm border"
          aria-busy="true"
        >
          <EventCalendarGrid<CalendarGridDatum>
            period={surface.period}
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

/**
 * The period's inline totals stream with its read. A failed read is reported
 * and retried by the body's section; its next success re-arms the totals.
 */
function CalendarPeriodTotals({
  input,
  activePeriod,
}: {
  input: CalendarRangeInput;
  activePeriod: ActivePeriod;
}) {
  const options = calendar.range.queryOptions(input);
  const { dataUpdatedAt } = useQuery({ ...options, enabled: false });
  return (
    <CatchBoundary getResetKey={() => dataUpdatedAt} errorComponent={NoTotals}>
      <Suspense fallback={null}>
        <PeriodTotals options={options} activePeriod={activePeriod} />
      </Suspense>
    </CatchBoundary>
  );
}

const NoTotals = () => null;

function PeriodTotals({
  options,
  activePeriod,
}: {
  options: ReturnType<typeof calendar.range.queryOptions>;
  activePeriod: ActivePeriod;
}) {
  const { data } = useSuspenseQuery(options);
  const spend = periodSpendOf(activePeriod, data.days);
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
  neighbours,
}: {
  input: CalendarRangeInput;
  neighbours: readonly CalendarRead[];
}) {
  const { data, isError, error, refetch } = useSuspenseQuery(
    calendar.schedule.queryOptions(input),
  );
  usePrefetchNeighbours(neighbours);
  return (
    <>
      {isError && (
        <CalendarRangeError error={error} onRetry={() => void refetch()} />
      )}
      <CalendarSchedule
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
function CalendarRangeRead({
  surface,
  input,
  neighbours,
  anchor,
  activePeriod,
  today,
  shownKinds,
  dinnersMetric,
  shade,
  yearLayout,
  selectedDay,
  onSelectDay,
  onInspect,
  onOpenSeason,
  onCreate,
  onOpenRange,
  defaultCreate,
}: {
  surface: Exclude<CalendarSurface, { kind: "schedule" }>;
  input: CalendarRangeInput;
  neighbours: readonly CalendarRead[];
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
  /** The kind an empty agenda's "Add something" creates. */
  defaultCreate: CalendarCreatableKind;
}) {
  const { data, isError, error, refetch } = useSuspenseQuery(
    calendar.range.queryOptions(input),
  );
  usePrefetchNeighbours(neighbours);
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
      void move.request
        .then(() =>
          toast.success(`${move.label} moved to ${dayName(nextStart)}`, {
            action: {
              label: "Undo",
              onClick: () => {
                setMoved(null);
                void moveItem(item, item.startDate)
                  ?.request.then(() =>
                    toast.success(
                      `${move.label} moved back to ${dayName(item.startDate)}`,
                    ),
                  )
                  .catch(showErrorToast);
              },
            },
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
  const renderDayNote = useCallback(
    (date: Date) => {
      const day = formatPlainDate(date);
      if (!lateOverflow || day !== rolled.date) return null;
      return (
        <button
          type="button"
          className="flex h-5 shrink-0 cursor-pointer items-center rounded-sm px-1 text-start text-2xs font-medium text-urgency outline-none hover:bg-urgency-surface focus-visible:ring-2 focus-visible:ring-primary"
          onClick={(event) => {
            event.stopPropagation();
            onSelectDay(day);
          }}
        >
          +{lateOverflow} more late
        </button>
      );
    },
    [lateOverflow, onSelectDay, rolled.date],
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
          items={itemsOn(day)}
          summary={summary}
          today={today}
          onOpen={(item) => onInspect(item, day)}
        />
      ) : null;
    },
    [itemsOn, onInspect, summaries, today],
  );

  return (
    <EntityDisplayImagesProvider refs={imageRefs} seeded={seededImages}>
      {isError && (
        <CalendarRangeError error={error} onRetry={() => void refetch()} />
      )}
      {surface.kind !== "agenda" && items.length === 0 && (
        <output className="text-sm text-muted-foreground">
          No events in this period.
        </output>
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
          onPlanDinner={showsMeals ? planDinner : undefined}
          onDayClick={onSelectDay}
          onInspect={onInspect}
          emptyMessage={
            <Description>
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
            </Description>
          }
        />
      ) : surface.kind === "long" ? (
        <CalendarLongPeriod
          period={surface.period}
          yearLayout={yearLayout}
          start={activePeriod.startDate}
          end={activePeriod.endDateExclusive}
          items={items}
          summaries={summaries}
          plantingSeasons={plantingSeasons}
          rolled={rolled}
          today={today}
          shade={shade}
          showsMeals={showsMeals}
          selectedDay={selectedDay}
          onSelectDay={onSelectDay}
          onInspect={onInspect}
          onOpenSeason={onOpenSeason}
          renderPeek={renderPeek}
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
            className="flex min-w-0 flex-col overflow-hidden rounded-sm border"
          >
            <EventCalendarGrid<CalendarGridDatum>
              period={surface.period}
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
  period: Pick<ActivePeriod, "start" | "end">,
  summaries: Record<string, CalendarDaySummary>,
) => {
  const days: string[] = [];
  for (
    let cursor = period.start;
    cursor < period.end;
    cursor = addDays(cursor, 1)
  )
    days.push(formatPlainDate(cursor));
  return sumSpend(days, summaries);
};

const sumSpend = (
  days: readonly string[],
  summaries: Record<string, CalendarDaySummary>,
) => {
  const total = sumCalendarDays(
    days.flatMap((day) => {
      const summary = summaries[day];
      return summary ? [summary] : [];
    }),
  );
  return { actual: total.actualSpend, planned: total.plannedSpend };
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
    <div className="flex min-w-0 items-baseline justify-between gap-1">
      <dt className="truncate">{label}</dt>
      <dd
        className={cn(
          "shrink-0 font-mono text-xs text-foreground tabular-nums",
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
    <div className="flex min-w-0 flex-col gap-1 text-2xs text-muted-foreground">
      <span className="truncate text-[11px] leading-4 font-semibold text-foreground-strong">
        {label}
      </span>
      <dl className="flex min-w-0 flex-col gap-0.5">
        {total.actualSpend !== 0 && (
          <GutterFigure label="Spent">{money(total.actualSpend)}</GutterFigure>
        )}
        {total.plannedSpend !== 0 && (
          <GutterFigure label="Planned" className="text-warning-ink">
            {money(total.plannedSpend)}
          </GutterFigure>
        )}
        {dinners && (
          <div className="flex min-w-0 flex-col gap-0.5">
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
