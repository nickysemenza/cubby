import {
  calendarItemKey,
  sumCalendarDays,
  type CalendarDaySummary,
  type CalendarItem,
  type CalendarPlantingSeason,
  type CalendarRangeInput,
  type CalendarRangeOut,
  type CalendarSourceKind,
} from "@cubby/schemas/calendar";
import type { EntityRef } from "@cubby/schemas/entity";
import { fieldValueOf } from "@cubby/schemas/field-envelope";
import { includeExcludeValues } from "@cubby/schemas/filter-sentinel-fields";
import { EyeSlashIcon } from "@phosphor-icons/react/dist/csr/EyeSlash";
import type { Icon } from "@phosphor-icons/react/lib";
import {
  useQuery,
  useQueryClient,
  useSuspenseQuery,
} from "@tanstack/react-query";
import { CatchBoundary } from "@tanstack/react-router";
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

import { EntityIdentityMark } from "~/entity/components/entity-identity-mark";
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
import { useIsMobile } from "~/lib/hooks/use-mobile";
import {
  HOUSEHOLD_TIMEZONE,
  householdLocalDate,
  shiftPlainDate,
} from "~/lib/household-date";
import { formatCurrency } from "~/lib/number-format";
import { formatPlainDate, parsePlainDate } from "~/lib/plain-date";
import { useHouseholdToday } from "~/lib/use-household-today";
import { KeyNumbers } from "~/ui/domain/key-numbers";
import { Picker } from "~/ui/forms/picker";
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

import { CalendarAgenda } from "./calendar-agenda";
import {
  type CalendarDayRange,
  CalendarDayInteractionProvider,
} from "./calendar-day-interaction";
import { isOngoingItem } from "./calendar-day-list";
import {
  type CalendarCreatableKind,
  CalendarDayPeekBody,
} from "./calendar-day-panel";
import type { CalendarKindCounts } from "./calendar-filter-bar";
import type { CalendarFilters } from "./calendar-filters";
import type { CalendarShade } from "./calendar-heat";
import { KIND_ICONS } from "./calendar-icons";
import {
  CalendarDayInspector,
  type CalendarInspectorRoot,
  calendarInspectorTitle,
  CalendarRangeInspector,
  CalendarRecordInspector,
  calendarRecordSeedName,
} from "./calendar-inspector";
import {
  CalendarItemPresentation,
  calendarItemTriggerClassName,
} from "./calendar-item-row";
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
import { CalendarOngoingStrip } from "./calendar-ongoing-strip";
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

const CALENDAR_ACTIVATION = {
  touchDelayMs: 350,
  touchTolerancePx: 12,
} as const;
function defaultCreateKind(source?: CalendarSourceKind): CalendarCreatableKind {
  const entity = source === "spending" ? "expense" : (source ?? "meal");
  return entity === "planting" || entity === "shipment" ? "task" : entity;
}
const NO_EVENTS: CalendarEvent<CalendarItem>[] = [];
const NO_KEYS: ReadonlySet<string> = new Set();
const ignoreEvents = () => {};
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

const canDropCalendarEvent = (
  update: EventCalendarProposedUpdate<CalendarItem>,
) => update.event.data?.interaction === "move";

/**
 * An item on the grid. A late item the read rolled forward draws on that day
 * (its true dates stay on the item, for a move and its undo).
 */
const toEvent = (
  item: CalendarItem,
  today: string,
  rolled: { date: string; keys: ReadonlySet<string> },
): CalendarEvent<CalendarItem> => {
  const { color, priority } = calendarItemPresentation(item, today).event;
  const key = calendarItemKey(item);
  const onRolledDay = rolled.keys.has(key);
  return {
    color,
    priority,
    id: key,
    title: item.title,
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

const spansDays = (item: CalendarItem) =>
  item.endDateExclusive !== shiftPlainDate(item.startDate, 1);

const lastDayOf = (item: CalendarItem) =>
  formatPlainDate(addDays(parsePlainDate(item.endDateExclusive), -1));

/**
 * A single-day record is a card that flows in its cell; a 2-4 day record is a
 * one-line tinted bar; an ongoing record draws only where it starts or ends.
 */
function CalendarGridEvent({
  occurrence,
  segment,
}: EventCalendarRenderEventProps<CalendarItem>) {
  const item = occurrence.event.data;
  if (!item) return occurrence.event.title;
  if (!spansDays(item))
    return <CalendarItemPresentation item={item} variant="card" />;
  if (!isOngoingItem(item))
    return <CalendarItemPresentation item={item} variant="row" edge={false} />;
  const starts = !segment.continuesBefore;
  const ends = !segment.continuesAfter;
  return (
    <span className="flex min-w-0 flex-1 items-center gap-1">
      {!starts && <span aria-hidden>←</span>}
      <span className="min-w-0 truncate font-medium text-foreground">
        {item.title}
      </span>
      <span className="shrink-0">
        {starts && !ends
          ? "starts →"
          : `ends ${formatCalendarDay(lastDayOf(item), "monthDay")}`}
      </span>
    </span>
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
    (item: CalendarRecordRef & { title: string }): CalendarRecordRef => {
      const record = { kind: item.kind, id: item.id };
      recordNames.current.set(formatCalendarRecord(record), item.title);
      void prefetchEntityPreview(queryClient, item.kind, item.id);
      return record;
    },
    [queryClient],
  );
  /** A record from the grid or agenda opens under its day: `Dec 11 › Meal`. */
  const inspectOnDay = useCallback(
    (item: CalendarItem, day: string | undefined) => {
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
  const cachedRange = useQuery({
    ...calendar.range.queryOptions(read.input),
    enabled: false,
  }).data;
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
    <>
      <Stack gap="xs">
        <Row align="center" wrap gap="xs">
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
          <h2 className="font-heading text-base font-semibold tracking-tight">
            {periodTitle}
          </h2>
          {surface.kind !== "schedule" && (
            <CalendarPeriodTotals
              key={readKey}
              input={read.input}
              activePeriod={activePeriod}
            />
          )}
          <Picker
            mode="segmented"
            label="Calendar period"
            className="md:ms-auto"
            options={periodOptions}
            value={period}
            onValueChange={(value) => {
              const next = PERIOD_OPTIONS.find(
                (option) => option.value === value,
              );
              if (next) onPeriodChange(next.value);
            }}
          />
          <CalendarMoreMenu items={menu} />
        </Row>
        {filterControls || surface.kind === "long" ? (
          <Row align="center" wrap gap="xs">
            {filterControls}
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
                icon={EyeSlashIcon}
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
                    shade={shade}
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
    </>
  );
}

/** Each surface's own frame while its period streams, never another period's records. */
function CalendarPeriodPlaceholder({
  surface,
  anchor,
  activePeriod,
}: {
  surface: CalendarSurface;
  anchor: Date;
  activePeriod: ActivePeriod;
}) {
  switch (surface.kind) {
    case "grid":
      return (
        <div className="flex min-w-0 flex-col border" aria-busy="true">
          <EventCalendarGrid<CalendarItem>
            period={surface.period}
            events={NO_EVENTS}
            date={anchor}
            timeZone={HOUSEHOLD_TIMEZONE}
            loading
            renderEvent={CalendarGridEvent}
            onEventsChange={ignoreEvents}
            className="border-0"
          />
        </div>
      );
    case "long":
      return (
        <CalendarLongPeriodPlaceholder
          period={surface.period}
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
  shade,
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
  shade: CalendarShade;
  selectedDay?: string;
  onSelectDay: (day?: string) => void;
  /** A record opened on the day it was clicked on. */
  onInspect: (item: CalendarItem, day: string | undefined) => void;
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
  const { items, days: summaries, rollForward, plantingSeasons } = data;
  const imageRefs = useMemo<EntityRef[]>(
    () => [
      ...items.map((item) => ({ entityKind: item.kind, entityId: item.id })),
      ...items.flatMap((item) =>
        item.kind === "shipment" && item.carrierId
          ? [{ entityKind: "vendor" as const, entityId: item.carrierId }]
          : [],
      ),
    ],
    [items],
  );
  const seededImages = useMemo(
    () =>
      Object.fromEntries([
        ...items.map((item) => [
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
    [items],
  );

  const rolled = useMemo(
    () => ({
      date: rollForward?.date ?? "",
      keys: rollForward ? new Set(rollForward.itemIds) : NO_KEYS,
    }),
    [rollForward],
  );
  const sourceEvents = useMemo(
    () => items.map((item) => toEvent(item, today, rolled)),
    [items, rolled, today],
  );
  // A drag shows its result until the next read replaces the events it moved.
  const [moved, setMoved] = useState<{
    source: CalendarEvent<CalendarItem>[];
    events: CalendarEvent<CalendarItem>[];
  } | null>(null);
  const events = moved?.source === sourceEvents ? moved.events : sourceEvents;
  const onEventsChange = useCallback(
    (next: CalendarEvent<CalendarItem>[]) =>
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
    (update: EventCalendarProposedUpdate<CalendarItem>) => {
      const item = update.event.data;
      if (item?.interaction !== "move") return false;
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

  /** An agenda row opens under the first day it shows on. */
  const firstShownDay = useCallback(
    (item: CalendarItem) =>
      rolled.keys.has(calendarItemKey(item))
        ? rolled.date
        : item.startDate < activePeriod.startDate
          ? activePeriod.startDate
          : item.startDate,
    [activePeriod.startDate, rolled],
  );
  const renderAgendaItem = useCallback(
    (item: CalendarItem) => (
      <button
        type="button"
        onClick={() => onInspect(item, firstShownDay(item))}
        className={calendarItemTriggerClassName}
      >
        <CalendarItemPresentation item={item} variant="card" />
      </button>
    ),
    [firstShownDay, onInspect],
  );

  // Which items a day holds is the server's `days[day].itemIds`, not a span
  // comparison here — native renders the same buckets.
  const itemIncludesDay = useCallback(
    (item: CalendarItem, day: string) =>
      summaries[day]?.itemIds.includes(calendarItemKey(item)) ?? false,
    [summaries],
  );
  // Ongoing records are named once, in the strip, rather than in every day.
  const ongoingItems = useMemo(() => items.filter(isOngoingItem), [items]);
  const agendaItems = useMemo(
    () => items.filter((item) => !isOngoingItem(item)),
    [items],
  );
  const periodSpend = useMemo(
    () => periodSpendOf(activePeriod, summaries),
    [activePeriod, summaries],
  );
  const renderDayMeta = useCallback(
    (day: Date) => {
      const summary = summaries[formatPlainDate(day)];
      return summary?.actualSpend || summary?.plannedSpend ? (
        <DaySpend summary={summary} />
      ) : null;
    },
    [summaries],
  );
  const renderWeekRail = useCallback(
    (week: Date[]) => (
      <WeekSpendRail
        days={week.map((day) => formatPlainDate(day))}
        items={items}
        summaries={summaries}
      />
    ),
    [items, summaries],
  );
  const showWeekRail = periodSpend.actual !== 0 || periodSpend.planned !== 0;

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
        <CalendarDayPeekBody items={itemsOn(day)} summary={summary} />
      ) : null;
    },
    [itemsOn, summaries],
  );
  const showsMeals = shownKinds.includes("meal");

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
        <Stack gap="xs">
          {ongoingItems.length > 0 && (
            <div className="border border-b-0">
              <CalendarOngoingStrip
                items={ongoingItems}
                viewStart={activePeriod.startDate}
                today={today}
                onInspect={(item) => onInspect(item, firstShownDay(item))}
              />
            </div>
          )}
          <CalendarAgenda
            items={agendaItems}
            includesDay={itemIncludesDay}
            range={activePeriod}
            today={today}
            showAllDays={
              surface.period !== "month" && surface.period !== "4-weeks"
            }
            onDayClick={onSelectDay}
            renderDayMeta={(agendaDay) => (
              <DaySpend summary={summaries[agendaDay]} />
            )}
            renderItem={renderAgendaItem}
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
        </Stack>
      ) : surface.kind === "long" ? (
        <CalendarLongPeriod
          period={surface.period}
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
          {/* Dates, headers and the strip's place match the placeholder grid. */}
          <div className="flex min-w-0 flex-col border">
            <CalendarOngoingStrip
              items={ongoingItems}
              viewStart={input.startDate}
              today={today}
              onInspect={(item) => onInspect(item, firstShownDay(item))}
            />
            <EventCalendarGrid<CalendarItem>
              period={surface.period}
              events={events}
              date={anchor}
              timeZone={HOUSEHOLD_TIMEZONE}
              activation={CALENDAR_ACTIVATION}
              renderEvent={CalendarGridEvent}
              renderDayMeta={renderDayMeta}
              renderWeekRail={showWeekRail ? renderWeekRail : undefined}
              onEventsChange={onEventsChange}
              onEventClick={(occurrence, segment) => {
                const item = occurrence.event.data;
                if (item) onInspect(item, formatPlainDate(segment.day));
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

/** The day's recorded spend, then planned spend in warning ink; nothing when both are zero. */
function DaySpend({ summary }: { summary?: CalendarDaySummary }) {
  if (!summary || (!summary.actualSpend && !summary.plannedSpend)) return null;
  return (
    <span className="flex items-center gap-1 font-mono text-2xs text-muted-foreground tabular-nums">
      {summary.actualSpend !== 0 && (
        <span>
          <span className="sr-only">Recorded spend </span>
          {formatCurrency(summary.actualSpend)}
        </span>
      )}
      {summary.plannedSpend !== 0 && (
        <span className="text-warning-ink">
          <span className="sr-only">Planned spend </span>
          {formatCurrency(summary.plannedSpend)}
        </span>
      )}
    </span>
  );
}

/**
 * A rail row wraps instead of squeezing: when a name and its amount do not fit
 * on one line, the amount drops to its own right-aligned line, so names break
 * only between words. The mark rides inline with its name so the two wrap
 * together. Amounts stack as a digit-aligned column.
 */
const railRow = "flex min-w-0 flex-wrap items-start gap-x-1";
const railName = "min-w-0 flex-auto break-words";
const railAmount = "ml-auto shrink-0 font-mono tabular-nums";
const railMark = "mr-1 inline-flex align-text-bottom";

/**
 * Week total from the server's day summaries, then the week's spend by person
 * (purchaser on purchases, sole beneficiary on standalone expenses), every
 * spending category largest first, and every Project its spending names.
 * Names wrap and amounts are exact, so the rail hides nothing.
 */
function WeekSpendRail({
  days,
  items,
  summaries,
}: {
  days: readonly string[];
  items: readonly CalendarItem[];
  summaries: Record<string, CalendarDaySummary>;
}) {
  const total = sumSpend(days, summaries);
  const { people, categories, projects } = useMemo(() => {
    const inWeek = new Set(days);
    const byPerson = new Map<
      string,
      { id: string; name: string; amount: number }
    >();
    const byCategory = new Map<
      string,
      { name: string; emoji: string | null; amount: number }
    >();
    const byProject = new Map<string, number>();
    for (const item of items) {
      if (
        (item.kind !== "expense" && item.kind !== "purchase") ||
        !inWeek.has(item.startDate)
      )
        continue;
      const recordedAmount =
        item.kind === "purchase"
          ? item.ledgerAmount
          : item.future
            ? 0
            : (item.cost ?? 0);
      if (recordedAmount !== 0) {
        const owner =
          item.kind === "purchase"
            ? item.purchaser
            : item.spendingContext?.parties.length === 1
              ? item.spendingContext.parties[0]
              : null;
        if (owner) {
          const current = byPerson.get(owner.id);
          byPerson.set(owner.id, {
            id: owner.id,
            name: owner.name,
            amount: (current?.amount ?? 0) + recordedAmount,
          });
        }
      }
      for (const share of item.spendingContext?.spendingCategories ?? []) {
        const current = byCategory.get(share.id);
        byCategory.set(share.id, {
          name: share.name,
          emoji: share.emoji,
          amount: (current?.amount ?? 0) + (share.amount ?? 0),
        });
      }
      for (const name of item.spendingContext?.projectNames ?? [])
        byProject.set(name, (byProject.get(name) ?? 0) + 1);
    }
    return {
      people: [...byPerson.values()]
        .filter((person) => person.amount > 0)
        .sort((a, b) => b.amount - a.amount || a.name.localeCompare(b.name)),
      categories: [...byCategory.values()]
        .filter((category) => category.amount > 0)
        .sort((a, b) => b.amount - a.amount),
      projects: [...byProject.entries()]
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .map(([name]) => name),
    };
  }, [days, items]);
  if (!total.actual && !total.planned) return null;
  const ProjectIcon = KIND_ICONS.project;
  return (
    <div className="flex min-w-0 flex-col gap-0.5 text-2xs text-muted-foreground">
      <span className="font-mono text-xs font-semibold text-foreground tabular-nums">
        <span className="sr-only">Week recorded spend </span>
        {formatCurrency(total.actual)}
      </span>
      {total.planned !== 0 && (
        <span className="font-mono text-warning-ink tabular-nums">
          {formatCurrency(total.planned)} planned
        </span>
      )}
      {people.length > 0 && (
        <ul
          className="flex min-w-0 flex-col gap-0.5"
          aria-label="Spend by person"
        >
          {people.map((person) => (
            <li key={person.id} className={railRow}>
              <span className={railName}>
                <span className={railMark}>
                  <EntityIdentityMark
                    entity="ledgerParty"
                    id={person.id}
                    name={person.name}
                    displayImage={null}
                    size="compact"
                  />
                </span>
                {person.name}
              </span>
              <span className={railAmount}>
                {formatCurrency(person.amount, 2, { fixedCents: true })}
              </span>
            </li>
          ))}
        </ul>
      )}
      {(categories.length > 0 || projects.length > 0) && (
        <ul className="flex min-w-0 flex-col gap-0.5" aria-label="Top spending">
          {categories.map((category) => (
            <li key={category.name} className={railRow}>
              <span className={railName}>
                {category.emoji && (
                  <span aria-hidden className={railMark}>
                    {category.emoji}
                  </span>
                )}
                {category.name}
              </span>
              <span className={railAmount}>
                {formatCurrency(category.amount, 2, { fixedCents: true })}
              </span>
            </li>
          ))}
          {projects.map((name) => (
            <li key={name} className="flex min-w-0 items-start gap-1">
              <ProjectIcon className="mt-0.5 size-3 shrink-0" aria-hidden />
              <span className="min-w-0 break-words">{name}</span>
            </li>
          ))}
        </ul>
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
