"use client";

import {
  DndContext,
  type DndContextProps,
  DragOverlay,
  type DragEndEvent,
  type DragMoveEvent,
  type DragOverEvent,
  type DragStartEvent,
  useDraggable,
  useDroppable,
} from "@dnd-kit/core";
import { addDays, differenceInCalendarDays } from "date-fns";
import {
  type ComponentType,
  createContext,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";

import {
  createDndAnnouncements,
  cubbyDndScreenReaderInstructions,
} from "~/ui/forms/accessibility";
import { createDndAutoScroller } from "~/ui/forms/auto-scroll";
import { DragPreviewFrame } from "~/ui/forms/drag-preview-frame";
import {
  createValidTargetKeyboardCoordinates,
  useCubbyDndSensors,
} from "~/ui/forms/sensors";

import {
  type EventCalendarInstance,
  useEventCalendar,
  useEventCalendarSelector,
} from "./event-calendar-context";
import { toZoned, zonedStartOfDay } from "./event-calendar-lib";
import type {
  EventCalendarProposedUpdate,
  EventCalendarSegment,
} from "./event-calendar-types";

type GestureKind = "move";
export type EventCalendarDragData<T> = {
  calendarGesture: true;
  kind: GestureKind;
  segment: EventCalendarSegment<T>;
};
export type EventCalendarDropData = {
  calendarDrop: true;
  day: Date;
  allDay: boolean;
};

/** A press released over the chip's container can dispatch its click there. */
export function guardCalendarChipClick(press: PointerEvent, chip: HTMLElement) {
  const onRelease = (release: PointerEvent) => {
    if (release.pointerId !== press.pointerId) return;
    cleanup();
    if (release.type === "pointerup")
      suppressGestureClick(
        press.pointerId,
        (target) =>
          target instanceof Node && target !== chip && target.contains(chip),
      );
  };
  const cleanup = () => {
    window.removeEventListener("pointerup", onRelease);
    window.removeEventListener("pointercancel", onRelease);
    window.removeEventListener("blur", cleanup);
  };
  window.addEventListener("pointerup", onRelease);
  window.addEventListener("pointercancel", onRelease);
  window.addEventListener("blur", cleanup);
}

function suppressGestureClick(
  pointerId: number,
  shouldSuppress: (target: EventTarget | null) => boolean,
) {
  const cleanup = () => {
    window.removeEventListener("click", onClick, true);
    window.removeEventListener("pointerdown", cleanup, true);
    window.clearTimeout(timeout);
  };
  const onClick = (click: MouseEvent) => {
    if (click.detail === 0) return;
    if (click instanceof PointerEvent && click.pointerId !== pointerId) return;
    if (shouldSuppress(click.target)) {
      click.preventDefault();
      click.stopPropagation();
    }
    cleanup();
  };
  // A new press ends the guard, so intentional clicks can act on any
  // calendar immediately. The timeout also covers releases without a click.
  const timeout = window.setTimeout(cleanup, 300);
  window.addEventListener("click", onClick, true);
  window.addEventListener("pointerdown", cleanup, true);
}

/** Preserve feedback for a genuine move attempt on a locked event. */
export function beginBlockedEventCalendarGesture<T>(
  instance: EventCalendarInstance<T>,
  startEvent: PointerEvent,
  segment: EventCalendarSegment<T>,
) {
  const { clientX: startX, clientY: startY, pointerId } = startEvent;
  const event = segment.occurrence.event;
  const reason = event.readOnly
    ? "readOnly"
    : event.draggable === false
      ? "disabled"
      : "interactions-off";
  let activated = false;
  let priorCursor = "";
  const cleanup = () => {
    window.removeEventListener("pointermove", onMove);
    window.removeEventListener("pointerup", onRelease);
    window.removeEventListener("pointercancel", onRelease);
    window.removeEventListener("blur", cleanup);
    if (activated) {
      document.body.style.cursor = priorCursor;
      document.body.classList.remove("ec-drag-blocked");
    }
  };
  const onMove = (pointerEvent: PointerEvent) => {
    if (pointerEvent.pointerId !== pointerId || activated) return;
    if (
      Math.hypot(pointerEvent.clientX - startX, pointerEvent.clientY - startY) <
      (instance.settings.activation?.moveDistancePx ?? 5)
    ) {
      return;
    }
    activated = true;
    priorCursor = document.body.style.cursor;
    document.body.style.cursor = "not-allowed";
    document.body.classList.add("ec-drag-blocked");
    instance.settings.onDragBlocked?.(segment.occurrence, {
      gesture: "move",
      reason,
    });
  };
  const onRelease = (pointerEvent: PointerEvent) => {
    if (pointerEvent.pointerId !== pointerId) return;
    cleanup();
    if (!activated || pointerEvent.type !== "pointerup") return;
    suppressGestureClick(pointerId, () => true);
  };
  window.addEventListener("blur", cleanup);
  window.addEventListener("pointermove", onMove);
  window.addEventListener("pointerup", onRelease);
  window.addEventListener("pointercancel", onRelease);
}

const isDrag = (value: unknown): value is EventCalendarDragData<unknown> =>
  !!value && typeof value === "object" && "calendarGesture" in value;
const isDrop = (value: unknown): value is EventCalendarDropData =>
  !!value && typeof value === "object" && "calendarDrop" in value;

export function isEventCalendarKeyboardTarget(
  activeData: Record<string, unknown> | undefined,
  targetData: Record<string, unknown> | undefined,
) {
  if (!isDrag(activeData) || !isDrop(targetData)) return false;
  const sourceDay = activeData.segment.day;
  // The grip sits slightly left of its containing cell's center. Without
  // excluding that no-op cell, ArrowRight can choose the source again.
  return !sourceDay || sourceDay.getTime() !== targetData.day.getTime();
}

const calendarKeyboardCoordinates = createValidTargetKeyboardCoordinates(
  isEventCalendarKeyboardTarget,
);

export function proposeEventCalendarDrop<T>(
  data: EventCalendarDragData<T>,
  target: EventCalendarDropData,
  timeZone: string,
): EventCalendarProposedUpdate<T> | null {
  const occurrence = data.segment.occurrence;
  const sourceDay = zonedStartOfDay(data.segment.day, timeZone);
  const targetDay = zonedStartOfDay(target.day, timeZone);
  const delta = differenceInCalendarDays(
    toZoned(targetDay, timeZone),
    toZoned(sourceDay, timeZone),
  );
  const duration = occurrence.end.getTime() - occurrence.start.getTime();
  const start = addDays(toZoned(occurrence.start, timeZone), delta);
  const end = occurrence.allDay
    ? addDays(toZoned(occurrence.end, timeZone), delta)
    : new Date(start.getTime() + duration);
  if (start >= end) return null;
  return {
    event: occurrence.event,
    occurrence,
    start,
    end,
    allDay: occurrence.allDay,
    source: "drag",
  };
}

type State<T> = { active: EventCalendarDragData<T> | null; valid: boolean };
const CalendarDndContext = createContext<State<unknown>>({
  active: null,
  valid: true,
});

export function EventCalendarDndProvider<T>({
  children,
  DragContext = DndContext,
}: {
  children: React.ReactNode;
  DragContext?: ComponentType<DndContextProps>;
}) {
  const instance = useEventCalendar<T>();
  const { settings } = instance;
  const sensors = useCubbyDndSensors({
    pointerDistance: settings.activation?.moveDistancePx ?? 5,
    touchDelay: settings.activation?.touchDelayMs ?? 250,
    touchTolerance: settings.activation?.touchTolerancePx ?? 5,
    keyboardCoordinates: calendarKeyboardCoordinates,
  });
  // Hydration-stable id; see TableHeaderLayout for why the counter default breaks.
  const describedById = `DndDescribedBy-${useId()}`;
  const [active, setActive] = useState<EventCalendarDragData<T> | null>(null);
  const gestureScope = useRef<string | null>(null);
  const readScope = useCallback(() => {
    const { period, visibleRange } = instance.getState();
    return `${period}:${visibleRange.start.getTime()}:${visibleRange.end.getTime()}:${instance.settings.timeZone}`;
  }, [instance]);
  const scopeKey = useEventCalendarSelector<T, string>(readScope, {
    calendar: instance,
  });
  const [valid, setValid] = useState(true);
  const movingRef = useRef<{
    data: EventCalendarDragData<T>;
    target: EventCalendarDropData;
  } | null>(null);
  const apply = useCallback(
    (data: EventCalendarDragData<T>, target: EventCalendarDropData) => {
      const { settings } = instance;
      const update = proposeEventCalendarDrop(data, target, settings.timeZone);
      if (!update) {
        instance.internals.setDrag(null);
        setValid(false);
        return;
      }
      const allowed = settings.canDropEvent?.(update) ?? true;
      setValid(allowed);
      instance.internals.setDrag({
        kind: "move",
        occurrence: update.occurrence!,
        proposedStart: update.start,
        proposedEnd: update.end,
        proposedAllDay: update.allDay,
        proposedDayGranular: target.allDay,
        valid: allowed,
      });
    },
    [instance],
  );
  const edgeSize = settings.activation?.autoScrollEdgePx ?? 48;
  const maxSpeed = settings.activation?.autoScrollMaxStepPx ?? 15;
  const autoScroller = useMemo(
    () =>
      createDndAutoScroller({
        axis: "both",
        edgeSize,
        maxSpeed,
        onScroll: () => {
          const moving = movingRef.current;
          if (moving) apply(moving.data, moving.target);
        },
      }),
    [apply, edgeSize, maxSpeed],
  );
  useEffect(() => () => autoScroller.stop(), [autoScroller]);
  const onStart = useCallback(
    ({ active: item }: DragStartEvent) => {
      const data = item.data.current;
      if (isDrag(data)) {
        gestureScope.current = readScope();
        setValid(true);
        // SAFETY: every draggable in this provider is an event chip of this calendar's T.
        setActive(data as EventCalendarDragData<T>);
      }
    },
    [readScope],
  );
  const onMove = useCallback(
    ({ active: item, over }: DragMoveEvent | DragOverEvent) => {
      const dragged = item.data.current;
      const target = over?.data.current;
      if (gestureScope.current !== readScope()) return;
      if (!isDrag(dragged) || !isDrop(target)) {
        movingRef.current = null;
        autoScroller.stop();
        instance.internals.setDrag(null);
        setValid(false);
        return;
      }
      // SAFETY: every draggable in this provider is an event chip of this calendar's T.
      const data = dragged as EventCalendarDragData<T>;
      movingRef.current = { data, target };
      apply(data, target);
      const rect = item.rect.current.translated ?? item.rect.current.initial;
      if (!rect) return;
      autoScroller.update(
        { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 },
        [
          document.scrollingElement instanceof HTMLElement
            ? document.scrollingElement
            : null,
        ],
      );
    },
    [apply, autoScroller, instance, readScope],
  );
  const clear = useCallback(() => {
    instance.internals.setDrag(null);
    movingRef.current = null;
    autoScroller.stop();
    gestureScope.current = null;
    setActive(null);
  }, [autoScroller, instance]);
  useEffect(() => {
    if (gestureScope.current !== null && gestureScope.current !== scopeKey)
      clear();
  }, [clear, scopeKey]);
  useEffect(() => () => instance.internals.setDrag(null), [instance]);
  const onEnd = useCallback(
    ({ active: item, over }: DragEndEvent) => {
      const data = item.data.current;
      const target = over?.data.current;
      try {
        if (
          gestureScope.current !== readScope() ||
          !isDrag(data) ||
          !isDrop(target)
        )
          return;
        const source = data.segment.occurrence.event;
        const current = instance
          .getState()
          .events.find((event) => event.id === source.id);
        if (
          !current ||
          current.readOnly ||
          current.draggable === false ||
          current.start.getTime() !== source.start.getTime() ||
          current.end.getTime() !== source.end.getTime() ||
          current.allDay !== source.allDay
        )
          return;
        const { timeZone, canDropEvent } = instance.settings;
        // The final collision can differ from the last preview.
        const update = proposeEventCalendarDrop(
          data as EventCalendarDragData<T>,
          target,
          timeZone,
        );
        if (update && (canDropEvent?.(update) ?? true))
          instance.internals.applyProposedUpdate(update);
      } finally {
        clear();
      }
    },
    [clear, instance, readScope],
  );
  const state = useMemo(() => ({ active, valid }), [active, valid]);
  return (
    <CalendarDndContext.Provider value={state}>
      <DragContext
        id={describedById}
        sensors={sensors}
        autoScroll={false}
        onDragStart={onStart}
        onDragMove={onMove}
        onDragOver={onMove}
        onDragEnd={onEnd}
        onDragCancel={clear}
        accessibility={{
          container:
            typeof document === "undefined" ? undefined : document.body,
          screenReaderInstructions: cubbyDndScreenReaderInstructions,
          announcements: createDndAnnouncements({ item: (id) => id }),
        }}
      >
        {children}
        <DragOverlay dropAnimation={null}>
          {active?.segment ? (
            <DragPreviewFrame valid={valid} className="px-2 py-1 text-xs">
              {active.segment.occurrence.event.title}
            </DragPreviewFrame>
          ) : null}
        </DragOverlay>
      </DragContext>
    </CalendarDndContext.Provider>
  );
}

export function useEventCalendarDrag<T>(
  segment: EventCalendarSegment<T>,
  disabled = false,
) {
  return useDraggable({
    id: `calendar:move:${segment.occurrence.key}:${segment.day.getTime()}`,
    data: {
      calendarGesture: true,
      kind: "move",
      segment,
    } satisfies EventCalendarDragData<T>,
    disabled,
  });
}
export function useEventCalendarDrop(day: Date, allDay: boolean) {
  return useDroppable({
    id: `calendar:drop:${day.getTime()}:${allDay}`,
    data: {
      calendarDrop: true,
      day,
      allDay,
    } satisfies EventCalendarDropData,
  });
}
