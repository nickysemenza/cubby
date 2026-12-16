"use client";

import { mergeProps } from "@base-ui/react/merge-props";
import { useRender } from "@base-ui/react/use-render";
import { cn } from "cn";
import { type ReactNode, useCallback, useMemo } from "react";

import {
  EventCalendarContext,
  type EventCalendarInstance,
  type EventCalendarMonthSlots,
  EventCalendarMonthSlotsContext,
  EventCalendarRenderContext,
  type EventCalendarRenderEventProps,
  type EventCalendarRenderEventRoot,
  EventCalendarRenderRootContext,
  type UseEventCalendarStateOptions,
  useEventCalendarState,
} from "~/domains/calendar/ui/event-calendar/event-calendar-context";
import { EventCalendarDndProvider } from "~/domains/calendar/ui/event-calendar/event-calendar-dnd";
import { EventCalendarMonthView } from "~/domains/calendar/ui/event-calendar/event-calendar-month-view";
import type {
  CalendarEvent,
  CalendarPeriod,
} from "~/domains/calendar/ui/event-calendar/event-calendar-types";

interface EventCalendarRootProps<TData = unknown>
  extends
    Omit<useRender.ComponentProps<"div">, "children" | "defaultValue">,
    Pick<
      UseEventCalendarStateOptions<TData>,
      | "events"
      | "date"
      | "loading"
      | "timeZone"
      | "activation"
      | "eventOrder"
      | "onEventClick"
      | "onEventUpdate"
      | "canDropEvent"
      | "onDragBlocked"
      | "onSlotClick"
    > {
  period: CalendarPeriod;
  renderEvent: (props: EventCalendarRenderEventProps<TData>) => ReactNode;
  /** Compose the event's one interactive DOM node (for example, as a detached Popover trigger). */
  renderEventRoot?: EventCalendarRenderEventRoot<TData>;
  onEventsChange: (events: CalendarEvent<TData>[]) => void;
  children: ReactNode;
}

type EventCalendarGridProps<TData = unknown> = Omit<
  EventCalendarRootProps<TData>,
  "children"
> &
  EventCalendarMonthSlots & {
    /** Fit the desktop calendar to its viewport and offer weekly disclosures. */
    adaptive?: boolean;
  };

function EventCalendarRoot<TData = unknown>({
  period,
  className,
  render,
  events,
  date,
  loading,
  timeZone,
  activation,
  eventOrder,
  onEventClick,
  onEventUpdate,
  canDropEvent,
  onDragBlocked,
  onSlotClick,
  onEventsChange,
  renderEvent,
  renderEventRoot,
  children,
  ...rest
}: EventCalendarRootProps<TData>) {
  const instance = useEventCalendarState({
    period,
    events,
    date,
    loading,
    timeZone,
    activation,
    eventOrder,
    onEventClick,
    onEventUpdate,
    canDropEvent,
    onDragBlocked,
    onSlotClick,
    onEventsChange,
  });
  const root = useCallback(
    (element: HTMLElement | null) => instance.internals.setRootEl(element),
    [instance],
  );
  // SAFETY: the subtree reads these contexts back through hooks typed with the
  // same TData this root renders, so erasing TData here round-trips exactly.
  const erasedRenderEvent = renderEvent as (
    props: EventCalendarRenderEventProps<unknown>,
  ) => ReactNode;
  // SAFETY: as above; the root composer is only invoked with this calendar's occurrences.
  const erasedRenderEventRoot = renderEventRoot as
    | EventCalendarRenderEventRoot<unknown>
    | undefined;
  // SAFETY: as above; descendants read the instance through useEventCalendar<TData>.
  const erasedInstance = instance as EventCalendarInstance<unknown>;
  const rootProps = {
    "data-slot": "event-calendar",
    "data-period": period,
    ref: root,
    className: cn(
      "flex min-w-0 flex-col overflow-hidden rounded-sheet border border-border bg-sheet text-xs",
      className,
    ),
    children,
  };

  return (
    <EventCalendarContext.Provider value={erasedInstance}>
      <EventCalendarRenderContext.Provider value={erasedRenderEvent}>
        <EventCalendarRenderRootContext.Provider
          value={erasedRenderEventRoot ?? null}
        >
          <EventCalendarDndProvider>
            {useRender({
              defaultTagName: "div",
              render,
              props: mergeProps<"div">(rootProps, rest),
            })}
          </EventCalendarDndProvider>
        </EventCalendarRenderRootContext.Provider>
      </EventCalendarRenderContext.Provider>
    </EventCalendarContext.Provider>
  );
}

/** Week (with the next week below), fortnight, 4 weeks and month: one engine of week rows. */
function EventCalendarGrid<TData = unknown>({
  renderWeekRail,
  weekRailLabel,
  renderDayNote,
  renderDaySlot,
  adaptive = false,
  ...props
}: EventCalendarGridProps<TData>) {
  const slots = useMemo(
    () => ({ renderWeekRail, weekRailLabel, renderDayNote, renderDaySlot }),
    [renderWeekRail, weekRailLabel, renderDayNote, renderDaySlot],
  );
  return (
    <EventCalendarRoot {...props}>
      <EventCalendarMonthSlotsContext.Provider value={slots}>
        <EventCalendarMonthView adaptive={adaptive} />
      </EventCalendarMonthSlotsContext.Provider>
    </EventCalendarRoot>
  );
}

export type { EventCalendarRenderEventProps };
export { EventCalendarGrid };
