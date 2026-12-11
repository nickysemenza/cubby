import {
  calendarItemKey,
  calendarSourceEntity,
  sumCalendarDays,
  type CalendarDaySummary,
  type CalendarItem,
  type CalendarItemKind,
  type CalendarRangeInput,
  type CalendarSourceKind,
} from "@cubby/schemas/calendar";
import type { EntityRef } from "@cubby/schemas/entity";
import { fieldValueOf } from "@cubby/schemas/field-envelope";
import { includeExcludeValues } from "@cubby/schemas/filter-sentinel-fields";
import { EyeSlashIcon } from "@phosphor-icons/react/dist/csr/EyeSlash";
import {
  useQuery,
  useQueryClient,
  useSuspenseQuery,
} from "@tanstack/react-query";
import { CatchBoundary, useNavigate } from "@tanstack/react-router";
import { addDays } from "date-fns";
import type { ComponentProps } from "react";
import {
  type ReactNode,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useState,
} from "react";
import { toast } from "sonner";

import { EntityIdentityMark } from "~/entity/components/entity-identity-mark";
import type { EntityEditDialog as EntityEditDialogComponent } from "~/entity/editing/entity-edit-dialog";
import { useEntityCommands } from "~/entity/editing/use-entity-commands";
import {
  browserEntityDetailLink,
  isBrowserRoutedEntity,
} from "~/entity/entities";
import type { EntityWorkbenchInspector as EntityWorkbenchInspectorComponent } from "~/entity/entity-detail/entity-workbench-inspector";
import {
  EntityDisplayImagesProvider,
  entityDisplayImageKey,
} from "~/entity/entity-media/entity-display-images";
import { prefetchEntityPreview } from "~/entity/entity-query";
import { recordOpeningState } from "~/entity/navigation/record-opening-state";
import {
  EventCalendarGrid,
  type EventCalendarRenderEventProps,
} from "~/features/calendar/event-calendar/event-calendar";
import type {
  CalendarEvent,
  CalendarPeriod,
  EventCalendarProposedUpdate,
} from "~/features/calendar/event-calendar/event-calendar-types";
import { DuplicateMealButton } from "~/features/meal/copy-meals";
import { calendar } from "~/integrations/tanstack-query/generated/domains/calendar.gen";
import { formatCalendarDay } from "~/lib/date-format";
import { useIsMobile } from "~/lib/hooks/use-mobile";
import { HOUSEHOLD_TIMEZONE, householdLocalDate } from "~/lib/household-date";
import { formatCurrency } from "~/lib/number-format";
import { formatPlainDate, parsePlainDate } from "~/lib/plain-date";
import { useHouseholdToday } from "~/lib/use-household-today";
import { KeyNumbers } from "~/ui/domain/key-numbers";
import { Picker } from "~/ui/forms/picker";
import { browserOnlyLazy } from "~/ui/primitives/browser-only-lazy";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import { EmptyState } from "~/ui/primitives/empty-state";
import { showErrorToast } from "~/ui/primitives/error-details";
import { ErrorDisplay } from "~/ui/primitives/error-display";
import { ListLoadingSkeleton } from "~/ui/primitives/loading-skeletons";
import { QuerySection } from "~/ui/primitives/query-section";
import { FloatingInspectorLayout } from "~/ui/surfaces/floating-inspector";
import { PrevNextButtons } from "~/ui/surfaces/prev-next-buttons";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

import { CalendarAgenda } from "./calendar-agenda";
import { isOngoingItem } from "./calendar-day-list";
import {
  CalendarDayPanel,
  type CalendarCreatableKind,
} from "./calendar-day-panel";
import type { CalendarFilters } from "./calendar-filters";
import { KIND_ICONS } from "./calendar-icons";
import {
  CalendarItemPresentation,
  calendarItemTriggerClassName,
} from "./calendar-item-row";
import {
  calendarItemCreateRequest,
  calendarItemPresentation,
} from "./calendar-kind-registry";
import { CalendarOngoingStrip } from "./calendar-ongoing-strip";
import {
  formatCalendarPeriodTitle,
  getCalendarPeriodRange,
  householdCalendarDate,
  isLongCalendarPeriod,
  shiftCalendarPeriod,
  type CalendarViewPeriod,
} from "./calendar-period";
import {
  CalendarPlanner,
  CalendarPlannerPlaceholder,
} from "./calendar-planner";
import {
  calendarRead,
  calendarReadKey,
  type CalendarRead,
  prefetchCalendarRead,
} from "./calendar-read";
import { CalendarSchedule } from "./calendar-schedule";
import { calendarKinds } from "./calendar-search";

const CALENDAR_ACTIVATION = {
  touchDelayMs: 350,
  touchTolerancePx: 12,
} as const;
function defaultCreateKind(source?: CalendarSourceKind): CalendarCreatableKind {
  const entity = calendarSourceEntity(source ?? "meal");
  return entity === "planting" || entity === "shipment" ? "task" : entity;
}
const NO_ITEMS: CalendarItem[] = [];
const NO_EVENTS: CalendarEvent<CalendarItem>[] = [];
const ignoreEvents = () => {};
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
const GRID_PERIOD_OPTIONS = [
  { value: "week", label: "Week" },
  { value: "fortnight", label: "2 weeks" },
  { value: "4-weeks", label: "4 weeks" },
  { value: "month", label: "Month" },
] as const;
const DATE_PERIOD_GROUP = { id: "dates", label: "Date grid", order: 0 };
const PERIOD_OPTIONS = [
  ...GRID_PERIOD_OPTIONS.map((option) => ({
    ...option,
    group: DATE_PERIOD_GROUP,
  })),
  { value: "quarter", label: "3 months", group: DATE_PERIOD_GROUP },
  { value: "half-year", label: "6 months", group: DATE_PERIOD_GROUP },
  { value: "year", label: "Year", group: DATE_PERIOD_GROUP },
  {
    value: "schedule",
    label: "Schedule",
    group: { id: "schedule", label: "Timeline", order: 1 },
  },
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

type CreateKind = CalendarCreatableKind | null;
type InspectedCalendarTarget = {
  entityKind: CalendarItemKind;
  id: string;
  name: string;
};

interface UnifiedCalendarProps {
  period: CalendarViewPeriod;
  date?: string;
  day?: string;
  /**
   * Server-side filters, already built from the URL by `buildCalendarFilters`.
   * Omitted by embedded surfaces that pin their own kinds.
   */
  filters?: CalendarFilters;
  /** The page's filter control, drawn on the navigation row. */
  filterBar?: ReactNode;
  /**
   * A kind set imposed by the surrounding page (the /meals calendar tab).
   * Sent to the SERVER as `kinds` rather than filtered in React: a
   * renderer-intrinsic omission has to be server-enforced, and the old
   * behaviour fetched four kinds a month to throw three away.
   */
  lockedKinds?: CalendarSourceKind[];
  /** Clears the Show filter; offered when it hides every kind. */
  onShowAllKinds?: () => void;
  onPeriodChange: (period: CalendarViewPeriod) => void;
  onDateChange: (date?: string) => void;
  onDayChange?: (day?: string) => void;
  /** Surface-specific toolbar controls for the period being shown. */
  periodActions?: (range: {
    startDate: string;
    endDateExclusive: string;
  }) => ReactNode;
}

function PeriodActions({
  render,
  range,
}: {
  render: UnifiedCalendarProps["periodActions"];
  range: { startDate: string; endDateExclusive: string };
}) {
  return render?.(range) ?? null;
}

const canDropCalendarEvent = (
  update: EventCalendarProposedUpdate<CalendarItem>,
) => update.event.data?.interaction === "move";

const toEvent = (
  item: CalendarItem,
  today: string,
): CalendarEvent<CalendarItem> => {
  const { color, priority } = calendarItemPresentation(item, today).event;
  return {
    color,
    priority,
    id: calendarItemKey(item),
    title: item.title,
    start: householdCalendarDate(item.startDate),
    end: householdCalendarDate(item.endDateExclusive),
    allDay: true,
    readOnly: item.interaction === "read-only",
    draggable: item.interaction === "move",
    data: item,
  };
};

const spansDays = (item: CalendarItem) =>
  item.endDateExclusive !==
  formatPlainDate(addDays(parsePlainDate(item.startDate), 1));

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
  | { kind: "planner" }
  | { kind: "schedule" };

function calendarSurface(
  period: CalendarViewPeriod,
  isMobile: boolean,
): CalendarSurface {
  if (period === "schedule") return { kind: "schedule" };
  if (period === "quarter" || period === "half-year" || period === "year")
    return { kind: "planner" };
  return isMobile ? { kind: "agenda", period } : { kind: "grid", period };
}

/** The neighbouring periods load once this one has, so stepping is instant. */
function usePrefetchNeighbours(neighbours: readonly CalendarRead[]) {
  const queryClient = useQueryClient();
  useEffect(() => {
    for (const read of neighbours) void prefetchCalendarRead(queryClient, read);
  }, [neighbours, queryClient]);
}

export function UnifiedCalendar({
  period: requestedPeriod,
  date,
  day,
  filters,
  filterBar,
  lockedKinds,
  onShowAllKinds,
  onPeriodChange,
  onDateChange,
  onDayChange,
  periodActions,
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
    () => calendarRead({ period, anchorDate, filters, lockedKinds }),
    [period, anchorDate, filters, lockedKinds],
  );
  const neighbours = useMemo(
    () =>
      ([-1, 1] as const).map((direction) =>
        calendarRead({
          period,
          anchorDate: formatPlainDate(
            shiftCalendarPeriod(parsePlainDate(anchorDate), period, direction),
          ),
          filters,
          lockedKinds,
        }),
      ),
    [anchorDate, filters, lockedKinds, period],
  );
  // Query keys own date/filter scope: a new scope mounts a fresh boundary, so
  // another range never masquerades as the newly selected calendar.
  const readKey = calendarReadKey(read);

  const [internalDay, setInternalDay] = useState<string>();
  const selectedDay = day ?? internalDay;
  const setSelectedDay = useCallback(
    (nextDay?: string) => {
      if (onDayChange) onDayChange(nextDay);
      else setInternalDay(nextDay);
    },
    [onDayChange],
  );
  const [createKind, setCreateKind] = useState<CreateKind>(null);
  const onCreateOpenChange = useCallback((open: boolean) => {
    if (!open) setCreateKind(null);
  }, []);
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
          <Row align="center" gap="xs" className="ml-auto">
            {filterBar}
            <PeriodActions render={periodActions} range={activePeriod} />
            <div className="w-28 shrink-0">
              <Picker
                mode="choose"
                label="Calendar period"
                options={
                  lockedKinds
                    ? GRID_PERIOD_OPTIONS
                    : isMobile
                      ? PERIOD_OPTIONS.filter(
                          (option) => !isLongCalendarPeriod(option.value),
                        )
                      : PERIOD_OPTIONS
                }
                value={period}
                onValueChange={(v) => {
                  const next = PERIOD_OPTIONS.find(
                    (option) => option.value === v,
                  );
                  if (next) onPeriodChange(next.value);
                }}
              />
            </div>
          </Row>
        </Row>

        {shownKinds.length === 0 ? (
          <EmptyState
            size="page"
            icon={EyeSlashIcon}
            action={
              onShowAllKinds && (
                <Button variant="outline" size="sm" onClick={onShowAllKinds}>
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
                selectedDay={selectedDay}
                onDayChange={setSelectedDay}
                onCreate={setCreateKind}
                defaultCreate={defaultCreateKind(shownKinds[0])}
              />
            )}
          </QuerySection>
        )}
      </Stack>

      {createKind ? (
        <Suspense fallback={null}>
          <LazyEntityEditDialog
            open
            onOpenChange={onCreateOpenChange}
            request={calendarItemCreateRequest(createKind, selectedDay)}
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
    case "planner":
      return (
        <CalendarPlannerPlaceholder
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

/** One period's records on the grid, the planner or the phone agenda. */
function CalendarRangeRead({
  surface,
  input,
  neighbours,
  anchor,
  activePeriod,
  today,
  selectedDay,
  onDayChange,
  onCreate,
  defaultCreate,
}: {
  surface: Exclude<CalendarSurface, { kind: "schedule" }>;
  input: CalendarRangeInput;
  neighbours: readonly CalendarRead[];
  anchor: Date;
  activePeriod: ActivePeriod;
  today: string;
  selectedDay?: string;
  onDayChange: (day?: string) => void;
  onCreate: (kind: CalendarCreatableKind) => void;
  /** The kind an empty agenda's "Add something" creates. */
  defaultCreate: CalendarCreatableKind;
}) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const { data, isError, error, refetch } = useSuspenseQuery(
    calendar.range.queryOptions(input),
  );
  usePrefetchNeighbours(neighbours);
  const { items, days: summaries } = data;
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
  const [inspected, setInspected] = useState<InspectedCalendarTarget | null>(
    null,
  );
  const openInspector = useCallback(
    (item: CalendarItem, options?: { keepDay?: boolean }) => {
      if (surface.kind === "agenda" && isBrowserRoutedEntity(item.kind)) {
        void navigate({
          ...browserEntityDetailLink(item.kind, item.id),
          state: recordOpeningState(item.id, { title: item.title }),
        });
        return;
      }
      if (!options?.keepDay) onDayChange(undefined);
      void prefetchEntityPreview(queryClient, item.kind, item.id);
      setInspected({ entityKind: item.kind, id: item.id, name: item.title });
    },
    [navigate, onDayChange, queryClient, surface.kind],
  );
  const selectDay = useCallback(
    (nextDay?: string) => {
      setInspected(null);
      onDayChange(nextDay);
    },
    [onDayChange],
  );
  const closePanel = useCallback(() => {
    setInspected(null);
    onDayChange(undefined);
  }, [onDayChange]);

  const sourceEvents = useMemo(
    () => items.map((item) => toEvent(item, today)),
    [items, today],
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

  const persistMove = useCallback(
    (update: EventCalendarProposedUpdate<CalendarItem>) => {
      const item = update.event.data;
      if (item?.interaction !== "move") return false;
      const nextStart = formatPlainDate(update.start);
      const nextEndExclusive = formatPlainDate(update.end);
      let request: Promise<unknown>;
      let label: string;
      if (item.kind === "meal") {
        label = "Meal";
        request = mealCommands.submit({
          operation: "update",
          intent: "calendar",
          id: item.id,
          data: { date: nextStart },
        });
      } else if (item.kind === "task") {
        label = "Task";
        const wasRange = spansDays(item);
        request = taskCommands.submit({
          operation: "update",
          intent: "schedule",
          id: item.id,
          data: {
            due: {
              start: nextStart,
              end: wasRange
                ? formatPlainDate(addDays(parsePlainDate(nextEndExclusive), -1))
                : null,
            },
          },
        });
      } else if (item.kind === "expense" && item.future) {
        label = "Expense";
        request = expenseCommands.submit({
          operation: "update",
          intent: "planned",
          id: item.id,
          data: { date: nextStart },
        });
      } else {
        return false;
      }
      void request
        .then(() => toast.success(`${label} updated`))
        .catch((cause: unknown) => {
          showErrorToast(cause);
          setMoved(null);
        });
      return true;
    },
    [expenseCommands, mealCommands, taskCommands],
  );

  const renderAgendaItem = useCallback(
    (item: CalendarItem) => (
      <button
        type="button"
        onClick={() => openInspector(item)}
        className={calendarItemTriggerClassName}
      >
        <CalendarItemPresentation item={item} variant="card" />
      </button>
    ),
    [openInspector],
  );

  // Which items a day holds is the server's `days[day].itemIds`, not a span
  // comparison here — native renders the same buckets.
  const itemIncludesDay = useCallback(
    (item: CalendarItem, day: string) =>
      summaries[day]?.itemIds.includes(calendarItemKey(item)) ?? false,
    [summaries],
  );
  const selectedItems = useMemo(
    () =>
      selectedDay
        ? items.filter((item) => itemIncludesDay(item, selectedDay))
        : NO_ITEMS,
    [items, selectedDay, itemIncludesDay],
  );
  const selectedSummary = selectedDay
    ? (summaries[selectedDay] ?? EMPTY_DAY_SUMMARY)
    : EMPTY_DAY_SUMMARY;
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

  const inspectorPanel = inspected ? (
    <Suspense fallback={null}>
      <LazyEntityWorkbenchInspector
        key={`${inspected.entityKind}:${inspected.id}`}
        entity={inspected.entityKind}
        id={inspected.id}
        seedName={inspected.name}
        back={
          selectedDay
            ? {
                label: formatCalendarDay(
                  householdCalendarDate(selectedDay),
                  "monthDay",
                ),
                onBack: () => setInspected(null),
              }
            : undefined
        }
        onClose={closePanel}
        overviewSupplement={
          inspected.entityKind === "meal" ? (
            <div className="flex items-center justify-end border-b border-border/60 px-4 py-1.5">
              <DuplicateMealButton mealId={inspected.id} />
            </div>
          ) : undefined
        }
      />
    </Suspense>
  ) : selectedDay && surface.kind !== "planner" ? (
    <CalendarDayPanel
      day={selectedDay}
      items={selectedItems}
      summary={selectedSummary}
      today={today}
      onDayChange={selectDay}
      onClose={closePanel}
      onCreate={onCreate}
      onInspect={(item) => openInspector(item, { keepDay: true })}
    />
  ) : null;

  const panelTitle = inspected
    ? inspected.name
    : selectedDay
      ? formatCalendarDay(
          householdCalendarDate(selectedDay),
          "weekdayLongMonthDay",
        )
      : "Calendar inspector";

  return (
    <EntityDisplayImagesProvider refs={imageRefs} seeded={seededImages}>
      <FloatingInspectorLayout
        panel={inspectorPanel}
        title={panelTitle}
        onClose={closePanel}
      >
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
                  onInspect={(item) => openInspector(item)}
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
              onDayClick={selectDay}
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
                    onClick={() => onCreate(defaultCreate)}
                  >
                    Add something
                  </button>
                  .
                </Description>
              }
            />
          </Stack>
        ) : surface.kind === "planner" ? (
          <CalendarPlanner
            start={activePeriod.startDate}
            end={activePeriod.endDateExclusive}
            items={items}
            summaries={summaries}
            today={today}
            selectedDay={selectedDay}
            onDayChange={selectDay}
            onInspect={(item) =>
              openInspector(item, { keepDay: Boolean(selectedDay) })
            }
          />
        ) : (
          // Dates, headers and the strip's place match the placeholder grid.
          <div className="flex min-w-0 flex-col border">
            <CalendarOngoingStrip
              items={ongoingItems}
              viewStart={input.startDate}
              today={today}
              onInspect={(item) => openInspector(item)}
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
              onEventClick={(occurrence) => {
                if (occurrence.event.data) openInspector(occurrence.event.data);
              }}
              onEventUpdate={persistMove}
              canDropEvent={canDropCalendarEvent}
              onSlotClick={(slot) => selectDay(formatPlainDate(slot.date))}
              className="border-0"
            />
          </div>
        )}
      </FloatingInspectorLayout>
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
