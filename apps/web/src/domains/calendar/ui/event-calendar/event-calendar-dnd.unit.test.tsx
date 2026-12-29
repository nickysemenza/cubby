import { DndContext } from "@dnd-kit/core";
import type {
  DndContextProps,
  DragEndEvent,
  DragStartEvent,
} from "@dnd-kit/core";
import { act, fireEvent, render } from "@testing-library/react";
import { fromPartial } from "@total-typescript/shoehorn";
import { useLayoutEffect } from "react";
import { beforeEach, expect, it, vi } from "vite-plus/test";

import {
  EventCalendarContext,
  type EventCalendarInstance,
  useEventCalendarState,
} from "./event-calendar-context";
import {
  beginBlockedEventCalendarGesture,
  EventCalendarDndProvider,
  guardCalendarChipClick,
  type EventCalendarDragData,
} from "./event-calendar-dnd";
import type {
  CalendarEvent,
  EventCalendarProposedUpdate,
} from "./event-calendar-types";

const callbacks: { current?: DndContextProps } = {};
function TestDragContext(props: DndContextProps) {
  useLayoutEffect(() => {
    callbacks.current = props;
  }, [props]);
  return <DndContext {...props} />;
}

const day = (number: number) => new Date(Date.UTC(2026, 6, number));
const event: CalendarEvent = {
  id: "event",
  title: "Synthetic event",
  start: day(1),
  end: day(2),
  allDay: true,
};
const source: EventCalendarDragData<unknown> = {
  calendarGesture: true,
  kind: "move",
  segment: {
    occurrence: {
      event,
      eventId: event.id,
      key: "event",
      start: event.start,
      end: event.end,
      allDay: true,
    },
    day: event.start,
    isStart: true,
    isEnd: true,
    continuesBefore: false,
    continuesAfter: false,
  },
};
const active = fromPartial<DragStartEvent["active"]>({
  data: { current: source },
  rect: { current: {} },
});
const dragTo = (target: number | null) =>
  fromPartial<DragEndEvent>({
    active,
    over:
      target === null
        ? null
        : {
            data: {
              current: { calendarDrop: true, allDay: true, day: day(target) },
            },
          },
  });

let instance: EventCalendarInstance<unknown>;
const save = vi.fn();
const blocked = vi.fn();
function Grid({ anchor = day(1), reject }: { anchor?: Date; reject?: number }) {
  const calendar = useEventCalendarState({
    period: "month",
    date: anchor,
    events: [event],
    timeZone: "UTC",
    onDragBlocked: blocked,
    onEventUpdate: save,
    canDropEvent: (update: EventCalendarProposedUpdate<unknown>) =>
      update.start.getTime() !==
      (reject === undefined ? undefined : day(reject).getTime()),
  });
  useLayoutEffect(() => {
    instance = calendar;
  }, [calendar]);
  return (
    <EventCalendarContext.Provider value={calendar}>
      <EventCalendarDndProvider DragContext={TestDragContext}>
        <span>Grid</span>
      </EventCalendarDndProvider>
    </EventCalendarContext.Provider>
  );
}

beforeEach(() => {
  save.mockClear();
  blocked.mockClear();
});

it("commits the final target after a grid rerender even when the last preview was blocked", () => {
  const { rerender } = render(<Grid reject={6} />);
  act(() =>
    callbacks.current!.onDragStart?.(fromPartial<DragStartEvent>({ active })),
  );
  act(() => callbacks.current!.onDragOver?.(dragTo(6)));
  expect(instance.getState().drag?.valid).toBe(false);

  rerender(<Grid reject={6} />);
  expect(instance.getState().drag?.valid).toBe(false);
  act(() => callbacks.current!.onDragEnd?.(dragTo(8)));

  expect(save).toHaveBeenCalledOnce();
  expect(save).toHaveBeenCalledWith(
    expect.objectContaining({ start: day(8), end: day(9) }),
  );
});

it("clears a preview outside the grid and will not commit a newly blocked final drop", () => {
  render(<Grid reject={8} />);
  act(() =>
    callbacks.current!.onDragStart?.(fromPartial<DragStartEvent>({ active })),
  );
  act(() => callbacks.current!.onDragOver?.(dragTo(6)));
  expect(instance.getState().drag?.valid).toBe(true);
  act(() => callbacks.current!.onDragOver?.(dragTo(null)));
  expect(instance.getState().drag).toBeNull();
  act(() => callbacks.current!.onDragOver?.(dragTo(6)));
  act(() => callbacks.current!.onDragEnd?.(dragTo(8)));
  expect(save).not.toHaveBeenCalled();
});

it("discards an old drag after the calendar range changes", () => {
  const { rerender } = render(<Grid />);
  act(() =>
    callbacks.current!.onDragStart?.(fromPartial<DragStartEvent>({ active })),
  );
  act(() => callbacks.current!.onDragOver?.(dragTo(6)));
  rerender(<Grid anchor={new Date("2026-08-01T00:00:00Z")} />);
  act(() => callbacks.current!.onDragEnd?.(dragTo(6)));
  expect(instance.getState().drag).toBeNull();
  expect(save).not.toHaveBeenCalled();
});

it("ends a blocked gesture on blur before activation and restores the cursor after activation", () => {
  render(<Grid />);
  const down = new PointerEvent("pointerdown", {
    pointerId: 4,
    clientX: 0,
    clientY: 0,
  });
  const move = () =>
    fireEvent.pointerMove(window, { pointerId: 4, clientX: 10, clientY: 0 });
  const priorCursor = document.body.style.cursor;
  document.body.style.cursor = "crosshair";
  try {
    beginBlockedEventCalendarGesture(instance, down, source.segment);
    fireEvent.blur(window);
    move();
    expect(blocked).not.toHaveBeenCalled();
    expect(document.body.style.cursor).toBe("crosshair");

    beginBlockedEventCalendarGesture(instance, down, source.segment);
    move();
    expect(blocked).toHaveBeenCalledOnce();
    expect(document.body.style.cursor).toBe("not-allowed");
    fireEvent.blur(window);
    expect(document.body.style.cursor).toBe("crosshair");
  } finally {
    document.body.style.cursor = priorCursor;
  }
});

it("suppresses a chip press released on its container but allows the next blank-cell click", () => {
  const { getByRole } = render(
    <table>
      <tbody>
        <tr>
          <td
            tabIndex={0}
            onClick={save}
            onKeyDown={(event) => {
              if (event.target === event.currentTarget && event.key === "Enter")
                save();
            }}
          >
            <button type="button">Event</button>
          </td>
        </tr>
      </tbody>
    </table>,
  );
  const chip = getByRole("button");
  const cell = getByRole("cell");
  guardCalendarChipClick(
    new PointerEvent("pointerdown", { pointerId: 4 }),
    chip,
  );
  fireEvent.pointerUp(window, { pointerId: 4 });
  fireEvent(
    cell,
    new PointerEvent("click", { pointerId: 4, detail: 1, bubbles: true }),
  );
  expect(save).not.toHaveBeenCalled();

  guardCalendarChipClick(
    new PointerEvent("pointerdown", { pointerId: 4 }),
    chip,
  );
  fireEvent.pointerUp(window, { pointerId: 4 });
  fireEvent.pointerDown(cell, { pointerId: 4 });
  fireEvent(
    cell,
    new PointerEvent("click", { pointerId: 4, detail: 1, bubbles: true }),
  );
  expect(save).toHaveBeenCalledOnce();
});
