import {
  createContext,
  type CSSProperties,
  type FocusEvent as ReactFocusEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import { formatCalendarDay } from "~/lib/date-format";
import { PeekPopover } from "~/ui/surfaces/peek-popover";

import { householdCalendarDate } from "./calendar-period";

/** Inclusive plain dates, `start <= end`. */
export type CalendarDayRange = { start: string; end: string };

const orderedRange = (a: string, b: string): CalendarDayRange =>
  a <= b ? { start: a, end: b } : { start: b, end: a };

/** Touch holds this long before a drag selects days instead of scrolling. */
const TOUCH_HOLD_MS = 350;
const TOUCH_TOLERANCE_PX = 12;
/** A range drag ends in a click on its last day; the cell ignores that click. */
const CLICK_AFTER_GESTURE_MS = 250;
/** Where a drag across days never starts: a record, a control, a link. */
const NOT_A_DAY =
  "[data-slot=event-calendar-event], button, a, input, textarea, select, [role=button]";
const PEEK_WIDTH_PX = 380;
const PEEK_GAP_PX = 8;

let lastRangeGestureAt = Number.NEGATIVE_INFINITY;
const wasRecentRangeGesture = () =>
  performance.now() - lastRangeGestureAt < CLICK_AFTER_GESTURE_MS;

interface CalendarDayInteraction {
  focusDay: string | undefined;
  selectedDay: string | undefined;
  range: CalendarDayRange | null;
  setFocusDay: (day: string) => void;
  onKeyDown: (event: ReactKeyboardEvent<HTMLElement>, day: string) => void;
  onPointerDown: (event: ReactPointerEvent<HTMLElement>, day: string) => void;
  onClick: (event: ReactMouseEvent<HTMLElement>, day: string) => void;
}

const CalendarDayInteractionContext =
  createContext<CalendarDayInteraction | null>(null);

/** Closes the floating day preview a record was opened from. */
const CalendarPeekCloseContext = createContext<(() => void) | null>(null);

/**
 * Inside a day's floating preview, closes it: Open on one of its records
 * hands off to the inspector and the preview steps aside. Null elsewhere.
 */
export function useCalendarPeekClose() {
  return useContext(CalendarPeekCloseContext);
}

/** A day cell's own element, found from any element inside the same grid. */
function dayCell(scope: Element | null, day: string) {
  return (scope ?? document).querySelector<HTMLElement>(
    `[data-calendar-day="${day}"]`,
  );
}

/** The peek sits beside its cell, on whichever side has room. */
function peekPlacement(cell: DOMRect): CSSProperties {
  const viewport = document.documentElement.clientWidth;
  const left =
    cell.right + PEEK_GAP_PX + PEEK_WIDTH_PX <= viewport - PEEK_GAP_PX
      ? cell.right + PEEK_GAP_PX
      : Math.max(PEEK_GAP_PX, cell.left - PEEK_GAP_PX - PEEK_WIDTH_PX);
  const top = Math.max(
    PEEK_GAP_PX,
    Math.min(cell.top, window.innerHeight - 320),
  );
  return { left, top, right: "auto" };
}

/**
 * Selection, keyboard, peek and range-drag for one grid of days. A grid
 * spreads `useCalendarDayCell(day)` on each day's cell; the provider owns
 * which day holds the roving tab stop, which day is open in the inspector,
 * the dragged range, and the read-only Space peek.
 *
 * - Click or Enter opens the day in the inspector (`onSelectDay`); with the
 *   inspector open, arrow keys move focus and the inspector follows.
 * - Arrows move focus by a day (←/→) or a row (↑/↓, `columns` days).
 *   Shift+arrow, or a drag across days from empty cell space, selects a range.
 * - Space opens the focused day's floating preview, whose records expand in
 *   place; Open on one shows the full record, Enter opens the day.
 * - Esc clears a range before anything else.
 * - Touch holds 350ms before a drag selects days, so a swipe still scrolls.
 *   Records keep their own drag to move (dnd-kit); a drag that starts on a
 *   record never selects days.
 */
export function CalendarDayInteractionProvider({
  days,
  columns = 7,
  verticalDay,
  today,
  selectedDay,
  onSelectDay,
  range,
  onRangeChange,
  renderPeek,
  children,
}: {
  /** Every day the grid draws, in reading order. */
  days: readonly string[];
  /** Days per row: what ↑/↓ step by. */
  columns?: number;
  verticalDay?: (day: string, direction: -1 | 1) => string | undefined;
  today: string;
  selectedDay?: string;
  onSelectDay: (day: string) => void;
  range: CalendarDayRange | null;
  onRangeChange: (range: CalendarDayRange | null) => void;
  /** The body of a day's Space preview; absent, Space does nothing. */
  renderPeek?: (day: string) => ReactNode;
  children: ReactNode;
}) {
  const [focusState, setFocusDay] = useState<string>();
  // The inspector's day takes the tab stop whenever it changes (J/K, a click).
  const [seenSelected, setSeenSelected] = useState(selectedDay);
  if (seenSelected !== selectedDay) {
    setSeenSelected(selectedDay);
    if (selectedDay) setFocusDay(selectedDay);
  }
  const has = (day: string | undefined): day is string =>
    day !== undefined && days.includes(day);
  const focusDay = has(focusState)
    ? focusState
    : has(selectedDay)
      ? selectedDay
      : has(today)
        ? today
        : days[0];

  const [peek, setPeek] = useState<{
    day: string;
    style: CSSProperties;
  } | null>(null);
  const scopeRef = useRef<HTMLDivElement>(null);
  // J/K step the inspector's day; a keyboard user on the grid moves with it.
  useEffect(() => {
    const scope = scopeRef.current;
    const active = document.activeElement;
    if (!selectedDay || !scope || !(active instanceof HTMLElement)) return;
    const activeDay = active.dataset.calendarDay;
    if (!activeDay || activeDay === selectedDay || !scope.contains(active))
      return;
    dayCell(scope, selectedDay)?.focus();
  }, [selectedDay]);

  const rangeAnchor = useRef<string | null>(null);
  const latest = useRef({
    days,
    range,
    selectedDay,
    onSelectDay,
    onRangeChange,
  });
  latest.current = { days, range, selectedDay, onSelectDay, onRangeChange };

  const pendingFocus = useRef<{ day: string; from: Element | null } | null>(
    null,
  );
  useLayoutEffect(() => {
    const pending = pendingFocus.current;
    pendingFocus.current = null;
    if (pending && document.activeElement === pending.from) {
      const target = dayCell(scopeRef.current, pending.day);
      if (!target?.closest("[hidden]")) target?.focus();
    }
  });

  const moveFocus = useCallback((day: string) => {
    setFocusDay(day);
    const from = document.activeElement;
    const target = dayCell(scopeRef.current, day);
    if (target && !target.closest("[hidden]")) {
      target.focus();
      if (document.activeElement === target) return;
    }
    // A disclosure may reveal the target in the same commit.
    pendingFocus.current = { day, from };
  }, []);

  const openPeek = useCallback((day: string) => {
    const cell = dayCell(scopeRef.current, day);
    if (!cell) return;
    setPeek({ day, style: peekPlacement(cell.getBoundingClientRect()) });
  }, []);

  const onKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLElement>, day: string) => {
      // Keys on a record or control inside the cell are that control's own.
      if (event.target !== event.currentTarget) return;
      if (event.altKey || event.metaKey || event.ctrlKey) return;
      const current = latest.current;
      if (event.key === "Escape" && current.range) {
        event.preventDefault();
        rangeAnchor.current = null;
        current.onRangeChange(null);
        return;
      }
      if (event.key === "Enter") {
        event.preventDefault();
        current.onSelectDay(day);
        return;
      }
      if (event.key === " ") {
        if (!renderPeek) return;
        event.preventDefault();
        openPeek(day);
        return;
      }
      const step =
        event.key === "ArrowLeft"
          ? -1
          : event.key === "ArrowRight"
            ? 1
            : event.key === "ArrowUp"
              ? -columns
              : event.key === "ArrowDown"
                ? columns
                : 0;
      if (step === 0) return;
      const vertical = event.key === "ArrowUp" || event.key === "ArrowDown";
      const next =
        vertical && verticalDay
          ? verticalDay(day, step < 0 ? -1 : 1)
          : current.days[current.days.indexOf(day) + step];
      event.preventDefault();
      if (!next) return;
      moveFocus(next);
      if (event.shiftKey) {
        rangeAnchor.current ??= day;
        current.onRangeChange(orderedRange(rangeAnchor.current, next));
        return;
      }
      rangeAnchor.current = null;
      // With the inspector open, it follows the focused day.
      if (current.selectedDay) current.onSelectDay(next);
    },
    [columns, moveFocus, openPeek, renderPeek, verticalDay],
  );

  const onPointerDown = useCallback(
    (event: ReactPointerEvent<HTMLElement>, origin: string) => {
      if (event.button !== 0 || !event.isPrimary) return;
      if (event.target instanceof Element && event.target.closest(NOT_A_DAY))
        return;
      const touch = event.pointerType === "touch";
      const { pointerId, clientX: startX, clientY: startY } = event;
      const scope = scopeRef.current;
      let armed = !touch;
      let active = false;
      const holdTimer = touch
        ? setTimeout(() => {
            armed = true;
            active = true;
            latest.current.onRangeChange({ start: origin, end: origin });
            window.addEventListener("touchmove", blockScroll, {
              passive: false,
            });
          }, TOUCH_HOLD_MS)
        : undefined;
      // Once a held touch is selecting days, the page must not scroll.
      function blockScroll(touchEvent: TouchEvent) {
        touchEvent.preventDefault();
      }
      const cleanup = () => {
        clearTimeout(holdTimer);
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onCancel);
        window.removeEventListener("touchmove", blockScroll);
      };
      function onMove(move: PointerEvent) {
        if (move.pointerId !== pointerId) return;
        if (!armed) {
          if (
            Math.hypot(move.clientX - startX, move.clientY - startY) >
            TOUCH_TOLERANCE_PX
          )
            cleanup();
          return;
        }
        const over = document
          .elementFromPoint(move.clientX, move.clientY)
          ?.closest<HTMLElement>("[data-calendar-day]");
        const day = over?.dataset.calendarDay;
        if (!day || (scope && !scope.contains(over))) return;
        if (!active && day === origin) return;
        active = true;
        latest.current.onRangeChange(orderedRange(origin, day));
      }
      function onUp(up: PointerEvent) {
        if (up.pointerId !== pointerId) return;
        cleanup();
        if (!active) return;
        lastRangeGestureAt = performance.now();
        rangeAnchor.current = null;
      }
      function onCancel(cancel: PointerEvent) {
        if (cancel.pointerId === pointerId) cleanup();
      }
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", onCancel);
    },
    [],
  );

  const onClick = useCallback(
    (_event: ReactMouseEvent<HTMLElement>, day: string) => {
      if (wasRecentRangeGesture()) return;
      setFocusDay(day);
      latest.current.onSelectDay(day);
    },
    [],
  );

  // A peek whose day leaves the grid (a new period) closes.
  const peekDay = peek && days.includes(peek.day) ? peek.day : null;
  useEffect(() => {
    if (peek && !peekDay) setPeek(null);
  }, [peek, peekDay]);
  const closePeek = useCallback(() => setPeek(null), []);
  const stepPeek = (delta: -1 | 1) => {
    if (!peekDay) return;
    const next = days[days.indexOf(peekDay) + delta];
    if (!next) return;
    setFocusDay(next);
    openPeek(next);
  };

  const value = useMemo(
    () => ({
      focusDay,
      selectedDay,
      range,
      setFocusDay,
      onKeyDown,
      onPointerDown,
      onClick,
    }),
    [focusDay, selectedDay, range, onKeyDown, onPointerDown, onClick],
  );

  return (
    <CalendarDayInteractionContext value={value}>
      <div ref={scopeRef} data-calendar-day-scope="" className="contents">
        {children}
      </div>
      {peekDay && peek && renderPeek ? (
        <PeekPopover
          key={peekDay}
          label={`${formatCalendarDay(householdCalendarDate(peekDay), "weekdayLongMonthDay")} peek`}
          title={formatCalendarDay(
            householdCalendarDate(peekDay),
            "weekdayLongMonthDay",
          )}
          style={peek.style}
          expandLabel="Open day"
          onClose={closePeek}
          onPrev={() => stepPeek(-1)}
          onNext={() => stepPeek(1)}
          onExpand={() => {
            setPeek(null);
            latest.current.onSelectDay(peekDay);
          }}
        >
          <CalendarPeekCloseContext value={closePeek}>
            {renderPeek(peekDay)}
          </CalendarPeekCloseContext>
        </PeekPopover>
      ) : null}
    </CalendarDayInteractionContext>
  );
}

/**
 * What a grid spreads on one day's cell: its day key, selected and in-range
 * state (styled in `styles.css`), the roving tab stop and the cell's keys,
 * click and range drag. Null outside a `CalendarDayInteractionProvider`, where
 * the cell keeps its own behaviour.
 */
export function useCalendarDayFocus() {
  return useContext(CalendarDayInteractionContext)?.setFocusDay;
}

export function useCalendarDayCell(day: string) {
  const interaction = useContext(CalendarDayInteractionContext);
  if (!interaction) return null;
  const { focusDay, selectedDay, range, setFocusDay } = interaction;
  const selected = day === selectedDay;
  return {
    "data-calendar-day": day,
    "data-selected": selected || undefined,
    "data-in-range":
      (range && day >= range.start && day <= range.end) || undefined,
    "aria-selected": selected,
    tabIndex: day === focusDay ? 0 : -1,
    onFocus: (event: ReactFocusEvent<HTMLElement>) => {
      if (event.target === event.currentTarget) setFocusDay(day);
    },
    onKeyDown: (event: ReactKeyboardEvent<HTMLElement>) =>
      interaction.onKeyDown(event, day),
    onPointerDown: (event: ReactPointerEvent<HTMLElement>) =>
      interaction.onPointerDown(event, day),
    onClick: (event: ReactMouseEvent<HTMLElement>) =>
      interaction.onClick(event, day),
  };
}
