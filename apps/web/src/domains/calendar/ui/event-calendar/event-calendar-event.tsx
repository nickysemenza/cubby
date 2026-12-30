"use client";

import { mergeProps } from "@base-ui/react/merge-props";
import { useRender } from "@base-ui/react/use-render";
import { cn } from "cn";
import { type CSSProperties, useState } from "react";

import {
  useEventCalendar,
  useEventCalendarRenderEvent,
  useEventCalendarRenderEventRoot,
  useEventCalendarSelector,
} from "~/domains/calendar/ui/event-calendar/event-calendar-context";
import {
  beginBlockedEventCalendarGesture,
  guardCalendarChipClick,
  useEventCalendarDrag,
} from "~/domains/calendar/ui/event-calendar/event-calendar-dnd";
import { spansCalendarDays } from "~/domains/calendar/ui/event-calendar/event-calendar-lib";
import type {
  EventCalendarDensity,
  EventCalendarSegment,
} from "~/domains/calendar/ui/event-calendar/event-calendar-types";
import { useDisplayNow } from "~/lib/hooks/use-display-now";

/** The dashed target of a move, with destructive ink when the drop is blocked. */
const EVENT_CALENDAR_GHOST = {
  move: "border border-dashed border-(--ec-event-color)/50 bg-(--ec-event-color)/8",
  invalid: "border-destructive/70 bg-destructive/10",
} as const;

function eventColorStyle(color: string | undefined): CSSProperties {
  // SAFETY: React CSSProperties omits custom properties; this is a CSS color.
  return {
    "--ec-event-color": color ?? "var(--color-primary)",
  } as CSSProperties;
}

interface EventCalendarEventProps<TData = unknown> extends Omit<
  useRender.ComponentProps<"button">,
  "children"
> {
  segment: EventCalendarSegment<TData>;
  /** A single-day record's lines in its cell, handed to `renderEvent`. */
  density?: EventCalendarDensity;
}

/** The interactive wrapper shared by single-day records and spanning bars. */
function EventCalendarEvent<TData = unknown>({
  segment,
  density,
  className,
  render,
  ...props
}: EventCalendarEventProps<TData>) {
  const instance = useEventCalendar<TData>();
  const renderEvent = useEventCalendarRenderEvent<TData>();
  const renderEventRoot = useEventCalendarRenderEventRoot<TData>();
  const { settings } = instance;
  const occurrence = segment.occurrence;
  const event = occurrence.event;
  const [mountedAt] = useState(Date.now);
  const now = useDisplayNow() ?? mountedAt;

  const isDragging = useEventCalendarSelector<TData, boolean>(
    (state) => state.drag?.occurrence.key === occurrence.key,
    { calendar: instance },
  );
  const moveDisabled = event.readOnly || event.draggable === false;
  const moveDrag = useEventCalendarDrag(segment, moveDisabled);
  const spansDays = spansCalendarDays(occurrence, settings.timeZone);
  const defaultContent = (
    <span className="truncate font-medium">{event.title}</span>
  );

  const content =
    renderEvent?.({ occurrence, segment, density }) ?? defaultContent;
  const label = event.label ?? event.title;
  const continues = segment.continuesBefore || segment.continuesAfter;

  const defaultProps = {
    type: "button" as const,
    ref: moveDrag.setNodeRef,
    ...moveDrag.attributes,
    ...moveDrag.listeners,
    "data-slot": "event-calendar-event",
    "data-all-day": occurrence.allDay || undefined,
    "data-dragging": isDragging || undefined,
    "data-past": occurrence.end.getTime() < now || undefined,
    title: label,
    "aria-label": continues
      ? `${label}, ${settings.i18n.labels.continues}`
      : label,
    style: eventColorStyle(event.color),
    onPointerDown: (e: React.PointerEvent<HTMLElement>) => {
      guardCalendarChipClick(e.nativeEvent, e.currentTarget);
      if (moveDisabled) {
        beginBlockedEventCalendarGesture(instance, e.nativeEvent);
      } else {
        moveDrag.listeners?.onPointerDown?.(e);
      }
    },
    onClick: (e: React.MouseEvent) => {
      e.stopPropagation();
      settings.onEventClick?.(occurrence, segment, e);
    },
    className: cn(
      "group/ec-event relative flex w-full min-w-0 cursor-pointer touch-none overflow-hidden text-start text-foreground select-none",
      "outline-none focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-1",
      "@container rounded-sm",
      // A single-day record is a bare line in its cell; a bar crossing days
      // keeps a tint so its extent stays visible.
      !spansDays
        ? "items-stretch hover:bg-well"
        : "items-center gap-1 bg-(--ec-event-color)/14 px-1.5 inset-ring inset-ring-(--ec-event-color)/18 hover:bg-(--ec-event-color)/22",
      "transition-[background-color,box-shadow] duration-150",
      "data-dragging:opacity-40",
      segment.continuesBefore && "rounded-s-none",
      segment.continuesAfter && "rounded-e-none",
      event.className,
      className,
    ),
    children: content,
  };

  return useRender({
    defaultTagName: "button",
    render: render ?? renderEventRoot?.({ occurrence, segment }),
    props: mergeProps<"button">(defaultProps, props),
  });
}

function EventCalendarDropPlaceholder({
  color,
  valid,
  className,
}: {
  color?: string;
  valid: boolean;
  className?: string;
}) {
  return (
    <div
      aria-hidden
      data-slot="event-calendar-drop-placeholder"
      data-drop-invalid={!valid || undefined}
      className={cn(
        "shrink-0 border border-dashed",
        valid
          ? "border-(--ec-event-color)/50 bg-(--ec-event-color)/8"
          : "border-destructive/70 bg-destructive/10",
        className,
      )}
      style={eventColorStyle(color)}
    />
  );
}

export {
  EVENT_CALENDAR_GHOST,
  eventColorStyle,
  EventCalendarDropPlaceholder,
  EventCalendarEvent,
};
