"use client";

import { addDays, type Locale } from "date-fns";
import {
  createContext,
  type ReactElement,
  type ReactNode,
  useContext,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";

import { useDisplayNow } from "~/lib/hooks/use-display-now";

import {
  type EventCalendarI18nConfig,
  type EventCalendarI18nOverrides,
  mergeEventCalendarI18n,
} from "./event-calendar-i18n";
import {
  buildEventIndex,
  defaultEventOrder,
  getDayKey,
  getRangeKey,
  getViewDateRange,
  toZoned,
  type EventCalendarDayBucket,
  type EventCalendarIndex,
  type WeekStartsOn,
  zonedStartOfDay,
} from "./event-calendar-lib";
import type {
  CalendarEvent,
  CalendarPeriod,
  EventCalendarDateRange,
  EventCalendarDensity,
  EventCalendarDragState,
  EventCalendarOccurrence,
  EventCalendarProposedUpdate,
  EventCalendarSegment,
  EventCalendarSlotInfo,
  EventCalendarUpdateResult,
} from "./event-calendar-types";

interface EventCalendarActivationConfig {
  moveDistancePx: number;
  touchDelayMs: number;
  touchTolerancePx: number;
  autoScrollEdgePx: number;
  autoScrollMaxStepPx: number;
}

interface EventCalendarCallbacks<TData> {
  onEventClick?: (
    occurrence: EventCalendarOccurrence<TData>,
    segment: EventCalendarSegment<TData>,
    e: React.MouseEvent,
  ) => void;
  onEventUpdate?: (
    update: EventCalendarProposedUpdate<TData>,
  ) => EventCalendarUpdateResult;
  canDropEvent?: (update: EventCalendarProposedUpdate<TData>) => boolean;
  onDragBlocked?: (
    occurrence: EventCalendarOccurrence<TData>,
    info: {
      gesture: "move";
      reason: "readOnly" | "disabled" | "interactions-off";
    },
  ) => void;
  onSlotClick?: (slot: EventCalendarSlotInfo, e: React.MouseEvent) => void;
  onEventsChange?: (events: CalendarEvent<TData>[]) => void;
}

interface EventCalendarRenderEventRootProps<TData> {
  occurrence: EventCalendarOccurrence<TData>;
  segment: EventCalendarSegment<TData>;
}

export type EventCalendarRenderEventRoot<TData> = (
  props: EventCalendarRenderEventRootProps<TData>,
) => ReactElement | undefined;

export interface EventCalendarRenderEventProps<TData = unknown> {
  occurrence: EventCalendarOccurrence<TData>;
  segment: EventCalendarSegment<TData>;
  /** How many lines a single-day record takes in its cell; absent on bars. */
  density?: EventCalendarDensity;
}

/** Day-grid extras a consumer draws beside the calendar's own content. */
export interface EventCalendarMonthSlots {
  /**
   * A trailing column per week row; `week` is the row's visible days and
   * `hiddenSpans` the spans past the row's lane cap.
   */
  renderWeekRail?: (
    week: Date[],
    row: { rowIndex: number; hiddenSpans: number },
  ) => ReactNode;
  weekRailLabel?: string;
  /** One line after a day's records that never folds away, or null. */
  renderDayNote?: (day: Date) => ReactNode;
  /** A last line for the day, drawn only while the cell has room, or null. */
  renderDaySlot?: (day: Date) => ReactNode;
}

export interface UseEventCalendarStateOptions<
  TData,
> extends EventCalendarCallbacks<TData> {
  period: CalendarPeriod;
  events: CalendarEvent<TData>[];
  date: Date;
  /** The period's events are still loading: each day draws a placeholder box. */
  loading?: boolean;
  timeZone?: string;
  locale?: Locale;
  weekStartsOn?: WeekStartsOn;
  i18n?: EventCalendarI18nOverrides;
  getEventPriority?: (event: CalendarEvent<TData>) => number;
  eventOrder?: (
    a: EventCalendarOccurrence<TData>,
    b: EventCalendarOccurrence<TData>,
  ) => number;
  weekendDays?: number[];
  activation?: Partial<EventCalendarActivationConfig>;
}

interface EventCalendarSettings<TData> extends EventCalendarCallbacks<TData> {
  timeZone: string;
  locale?: Locale;
  weekStartsOn: WeekStartsOn;
  i18n: EventCalendarI18nConfig;
  weekendDays: number[];
  activation?: Partial<EventCalendarActivationConfig>;
  eventOrder: (
    a: EventCalendarOccurrence<TData>,
    b: EventCalendarOccurrence<TData>,
  ) => number;
}

export interface EventCalendarState<TData> {
  period: CalendarPeriod;
  date: Date;
  visibleRange: EventCalendarDateRange;
  activeRange: EventCalendarDateRange;
  events: CalendarEvent<TData>[];
  loading: boolean;
  drag: EventCalendarDragState<TData> | null;
}

interface EventCalendarInternals<TData> {
  getIndex(): EventCalendarIndex<TData>;
  setDrag(drag: EventCalendarDragState<TData> | null): void;
  applyProposedUpdate(update: EventCalendarProposedUpdate<TData>): boolean;
  getSettingsVersion(): number;
  getRootEl(): HTMLElement | null;
  setRootEl(el: HTMLElement | null): void;
}

export interface EventCalendarInstance<TData> {
  getState(): EventCalendarState<TData>;
  subscribe(listener: () => void): () => void;
  settings: EventCalendarSettings<TData>;
  internals: EventCalendarInternals<TData>;
}

const DEFAULT_WEEKEND_DAYS = [0, 6];
const priorityOrderCache = new WeakMap<object, unknown>();
function priorityEventOrder<TData>(
  priority: (event: CalendarEvent<TData>) => number,
) {
  const cached = priorityOrderCache.get(priority);
  if (cached) {
    // SAFETY: the cache is keyed by this exact priority function, and the only
    // value ever stored under it is the order built for that function's TData.
    return cached as EventCalendarSettings<TData>["eventOrder"];
  }
  const order = (
    a: EventCalendarOccurrence<TData>,
    b: EventCalendarOccurrence<TData>,
  ) => priority(b.event) - priority(a.event) || defaultEventOrder(a, b);
  priorityOrderCache.set(priority, order);
  return order;
}

function resolveSettings<TData>(
  options: UseEventCalendarStateOptions<TData>,
): EventCalendarSettings<TData> {
  const priority =
    options.getEventPriority ??
    ((event: CalendarEvent<TData>) => event.priority ?? 0);
  return {
    timeZone:
      // oxlint-disable-next-line cubby/no-inline-display-format -- reads the runtime zone
      options.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
    locale: options.locale,
    weekStartsOn:
      options.weekStartsOn ?? options.locale?.options?.weekStartsOn ?? 0,
    i18n: mergeEventCalendarI18n(options.i18n),
    weekendDays: options.weekendDays ?? DEFAULT_WEEKEND_DAYS,
    activation: options.activation,
    eventOrder: options.eventOrder ?? priorityEventOrder(priority),
    onEventClick: options.onEventClick,
    onEventUpdate: options.onEventUpdate,
    canDropEvent: options.canDropEvent,
    onDragBlocked: options.onDragBlocked,
    onSlotClick: options.onSlotClick,
    onEventsChange: options.onEventsChange,
  };
}

function createEventCalendarStore<TData>(
  initial: UseEventCalendarStateOptions<TData>,
) {
  let options = initial;
  let settings = resolveSettings(options);
  let settingsVersion = 0;
  const internal: { drag: EventCalendarDragState<TData> | null } = {
    drag: null,
  };
  let snapshot: EventCalendarState<TData> | null = null;
  let rootEl: HTMLElement | null = null;
  let indexCache: {
    events: CalendarEvent<TData>[];
    rangeKey: string;
    zone: string;
    weekStartsOn: WeekStartsOn;
    order: EventCalendarSettings<TData>["eventOrder"];
    value: EventCalendarIndex<TData>;
  } | null = null;
  const listeners = new Set<() => void>();
  const invalidate = () => {
    snapshot = null;
  };
  const range = (period: CalendarPeriod, date: Date) =>
    getViewDateRange(period, date, {
      timeZone: settings.timeZone,
      weekStartsOn: settings.weekStartsOn,
    });
  const state = (): EventCalendarState<TData> => {
    if (snapshot) return snapshot;
    const period = options.period;
    const date = options.date;
    const ranges = range(period, date);
    snapshot = {
      period,
      date,
      ...ranges,
      events: options.events,
      loading: options.loading ?? false,
      drag: internal.drag,
    };
    return snapshot;
  };
  const notify = () => {
    listeners.forEach((listener) => listener());
  };
  const setEvents = (events: CalendarEvent<TData>[]) => {
    settings.onEventsChange?.(events);
  };
  const getIndex = () => {
    const current = state();
    const rangeKey = getRangeKey(current.visibleRange);
    if (
      indexCache &&
      indexCache.events === current.events &&
      indexCache.rangeKey === rangeKey &&
      indexCache.zone === settings.timeZone &&
      indexCache.weekStartsOn === settings.weekStartsOn &&
      indexCache.order === settings.eventOrder
    )
      return indexCache.value;
    const value = buildEventIndex(current.events, current.visibleRange, {
      timeZone: settings.timeZone,
      weekStartsOn: settings.weekStartsOn,
      eventOrder: settings.eventOrder,
    });
    indexCache = {
      events: current.events,
      rangeKey,
      zone: settings.timeZone,
      weekStartsOn: settings.weekStartsOn,
      order: settings.eventOrder,
      value,
    };
    return value;
  };
  const applyProposedUpdate = (update: EventCalendarProposedUpdate<TData>) => {
    const result = settings.onEventUpdate?.(update);
    if (result === false) return false;
    const adjusted = result && typeof result === "object" ? result : update;
    setEvents(
      state().events.map((event) =>
        event.id === update.event.id
          ? {
              ...event,
              start: adjusted.start ?? update.start,
              end: adjusted.end ?? update.end,
              allDay: adjusted.allDay ?? update.allDay,
            }
          : event,
      ),
    );
    return true;
  };
  const internals: EventCalendarInternals<TData> = {
    getIndex,
    setDrag: (drag) => {
      internal.drag = drag;
      invalidate();
      notify();
    },
    applyProposedUpdate,
    getSettingsVersion: () => settingsVersion,
    getRootEl: () => rootEl,
    setRootEl: (element) => {
      rootEl = element;
    },
  };
  const instance: EventCalendarInstance<TData> = {
    getState: state,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    get settings() {
      return settings;
    },
    internals,
  };
  return {
    instance,
    setOptions(next: UseEventCalendarStateOptions<TData>) {
      const prev = options;
      options = next;
      const watched: (keyof UseEventCalendarStateOptions<TData>)[] = [
        "period",
        "events",
        "date",
        "loading",
        "timeZone",
        "locale",
        "weekStartsOn",
        "i18n",
        "eventOrder",
        "weekendDays",
        "activation",
      ];
      const changed = watched.some((key) => prev[key] !== next[key]);
      settings = resolveSettings(next);
      if (changed) {
        settingsVersion++;
        invalidate();
      }
      return changed;
    },
    notify,
  };
}

export function useEventCalendarState<TData = unknown>(
  options: UseEventCalendarStateOptions<TData>,
): EventCalendarInstance<TData> {
  const [store] = useState(() => createEventCalendarStore(options));
  const changed = store.setOptions(options);
  const changedRef = useRef(changed);
  if (changed) changedRef.current = true;
  useLayoutEffect(() => {
    if (changedRef.current) {
      changedRef.current = false;
      store.notify();
    }
  });
  return store.instance;
}

export const EventCalendarContext =
  createContext<EventCalendarInstance<unknown> | null>(null);

export function useEventCalendar<TData = unknown>() {
  const instance = useContext(EventCalendarContext);
  if (!instance)
    throw new Error("useEventCalendar must be used within an event calendar");
  // SAFETY: EventCalendarRoot erases its own TData into this context; callers
  // name the same TData the calendar root was rendered with.
  return instance as EventCalendarInstance<TData>;
}

export function useEventCalendarSelector<TData = unknown, TSelected = unknown>(
  selector: (state: EventCalendarState<TData>) => TSelected,
  options?: {
    calendar?: EventCalendarInstance<TData>;
    isEqual?: (a: TSelected, b: TSelected) => boolean;
  },
): TSelected {
  const context = useContext(EventCalendarContext);
  // SAFETY: the context instance was erased from the TData its root rendered
  // with, which is the TData every selector in that subtree names.
  const instance =
    options?.calendar ?? (context as EventCalendarInstance<TData> | null);
  if (!instance) throw new Error("Calendar context is required");
  const last = useRef<TSelected | undefined>(undefined);
  const equal = options?.isEqual ?? Object.is;
  return useSyncExternalStore(
    instance.subscribe,
    () => {
      const next = selector(instance.getState());
      if (last.current !== undefined && equal(last.current, next))
        return last.current;
      last.current = next;
      return next;
    },
    () => selector(instance.getState()),
  );
}

const EMPTY_BUCKET: EventCalendarDayBucket = { spans: [], singles: [] };
const EMPTY_BARS: EventCalendarSegment[] = [];

export function useEventCalendarDay<TData = unknown>(day: Date) {
  const instance = useEventCalendar<TData>();
  const key = getDayKey(day, instance.settings.timeZone);
  // SAFETY: the shared empty bucket holds no events, so it is valid for any TData.
  const emptyBucket = EMPTY_BUCKET as EventCalendarDayBucket<TData>;
  const segments = useEventCalendarSelector<
    TData,
    EventCalendarDayBucket<TData>
  >(() => instance.internals.getIndex().byDay.get(key) ?? emptyBucket, {
    calendar: instance,
  });
  const activeRange = useEventCalendarSelector((state) => state.activeRange);
  const dayStart = zonedStartOfDay(day, instance.settings.timeZone);
  const [mountedAt] = useState(Date.now);
  const now = useDisplayNow() ?? mountedAt;
  return {
    segments,
    isToday: getDayKey(new Date(now), instance.settings.timeZone) === key,
    isOutside: dayStart < activeRange.start || dayStart >= activeRange.end,
  };
}

export function useEventCalendarWeek<TData = unknown>(day: Date) {
  const instance = useEventCalendar<TData>();
  const zone = instance.settings.timeZone;
  const dayStart = zonedStartOfDay(day, zone).getTime();
  const row = useEventCalendarSelector<
    TData,
    { bars: EventCalendarSegment<TData>[]; rowStart: Date | null }
  >(
    () => {
      const found = instance.internals.getIndex().weekRows.find((item) => {
        const start = zonedStartOfDay(item.rowStart, zone).getTime();
        const end = zonedStartOfDay(
          addDays(toZoned(item.rowStart, zone), 7),
          zone,
        ).getTime();
        return dayStart >= start && dayStart < end;
      });
      // SAFETY: the shared empty bar list holds no events, so it is valid for any TData.
      const emptyBars = EMPTY_BARS as EventCalendarSegment<TData>[];
      return {
        bars: found?.bars ?? emptyBars,
        rowStart: found?.rowStart ?? null,
      };
    },
    {
      calendar: instance,
      isEqual: (a, b) =>
        (a.rowStart?.getTime() ?? 0) === (b.rowStart?.getTime() ?? 0) &&
        (a.bars === b.bars ||
          (a.bars.length === b.bars.length &&
            a.bars.every((segment, index) => segment === b.bars[index]))),
    },
  );
  return {
    bars: row.bars,
    laneCount: row.bars.reduce(
      (max, segment) => Math.max(max, (segment.lane ?? 0) + 1),
      0,
    ),
    rowStart: row.rowStart,
  };
}

export function useEventCalendarSettings<TData = unknown>() {
  const instance = useEventCalendar<TData>();
  useEventCalendarSelector(() => instance.internals.getSettingsVersion());
  return instance.settings;
}

export const EventCalendarMonthSlotsContext =
  createContext<EventCalendarMonthSlots>({});

export function useEventCalendarMonthSlots() {
  return useContext(EventCalendarMonthSlotsContext);
}

export const EventCalendarRenderContext = createContext<
  ((props: EventCalendarRenderEventProps<unknown>) => ReactNode) | null
>(null);

export const EventCalendarRenderRootContext =
  createContext<EventCalendarRenderEventRoot<unknown> | null>(null);

export function useEventCalendarRenderEvent<TData = unknown>() {
  // SAFETY: EventCalendarRoot erased this renderer from the same TData.
  return useContext(EventCalendarRenderContext) as
    | ((props: EventCalendarRenderEventProps<TData>) => ReactNode)
    | null;
}

export function useEventCalendarRenderEventRoot<TData = unknown>() {
  // SAFETY: EventCalendarRoot erased this composer from the same TData.
  return useContext(
    EventCalendarRenderRootContext,
  ) as EventCalendarRenderEventRoot<TData> | null;
}
