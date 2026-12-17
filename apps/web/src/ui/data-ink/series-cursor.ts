import {
  useState,
  useRef,
  type FocusEvent,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
} from "react";

type Cursor = { period: string; locked: boolean } | null;

/** Share one cursor across comparable series. Keys are observation dates or
 * bucket labels, never offsets into another row's (possibly sparse) data. */
export function useSeriesCursor(hasPeriod: (period: string) => boolean) {
  const [cursor, setCursor] = useState<Cursor>(null);
  // Check the whole axis. A sparse peer can legitimately lack the selected date.
  if (cursor && !hasPeriod(cursor.period)) setCursor(null);
  const touch = useRef<{ id: number; start: number; dragging: boolean } | null>(
    null,
  );
  return {
    touch,
    cursor,
    preview(period: string) {
      setCursor((current) =>
        current?.locked || current?.period === period
          ? current
          : { period, locked: false },
      );
    },
    lock(period: string) {
      setCursor({ period, locked: true });
    },
    leave() {
      setCursor((current) => (current?.locked ? current : null));
    },
    clear() {
      setCursor(null);
    },
  };
}

export type SeriesCursor = ReturnType<typeof useSeriesCursor>;

export function seriesControls({
  periods,
  label,
  format,
  selection,
  spacing,
}: {
  periods: readonly string[];
  label: string;
  format: (index: number) => string;
  selection: SeriesCursor;
  spacing: "bars" | ((fraction: number) => number);
}) {
  const { touch, cursor, preview, leave, clear, lock } = selection;
  const last = periods.length - 1;
  const selected = cursor ? periods.indexOf(cursor.period) : last;
  function periodAt(event: MouseEvent<HTMLElement>) {
    const rect = event.currentTarget.getBoundingClientRect();
    const fraction = (event.clientX - rect.left) / (rect.width || 1);
    const index =
      spacing === "bars"
        ? Math.floor(fraction * periods.length)
        : spacing(fraction);
    return periods[Math.max(0, Math.min(last, index))];
  }
  return {
    type: "button" as const,
    disabled: last < 0,
    "aria-label":
      selected < 0
        ? label + ", " + (cursor?.period ?? "") + ", no observation"
        : label + ", " + format(selected),
    "aria-pressed": selected >= 0 && (cursor?.locked ?? false),
    "aria-keyshortcuts": "ArrowLeft ArrowRight Home End Escape",
    onPointerDown(event: PointerEvent<HTMLButtonElement>) {
      if (!event.isPrimary) return;
      touch.current =
        event.pointerType === "touch"
          ? { id: event.pointerId, start: event.clientX, dragging: false }
          : null;
    },
    onPointerMove(event: PointerEvent<HTMLButtonElement>) {
      if (event.pointerType === "touch") {
        const drag = touch.current;
        if (!drag || drag.id !== event.pointerId) return;
        if (!drag.dragging && Math.abs(event.clientX - drag.start) < 5) return;
        drag.dragging = true;
      }
      if (cursor?.locked) return;
      const period = periodAt(event);
      if (period !== undefined) preview(period);
    },
    onPointerLeave: leave,
    onPointerUp(event: PointerEvent<HTMLButtonElement>) {
      if (event.pointerType === "touch") leave();
    },
    onPointerCancel() {
      touch.current = null;
      leave();
    },
    onBlur: leave,
    onFocus(event: FocusEvent<HTMLButtonElement>) {
      const period = periods[last];
      if (period !== undefined && event.currentTarget.matches(":focus-visible"))
        preview(period);
    },
    onClick(event: MouseEvent<HTMLButtonElement>) {
      event.stopPropagation();
      // Browsers may synthesize a tap after a horizontal scrub.
      if (event.detail && touch.current?.dragging) {
        touch.current = null;
        return;
      }
      const period =
        event.detail === 0
          ? periods[selected < 0 ? last : selected]
          : periodAt(event);
      if (period === undefined) return;
      if (cursor?.locked && cursor.period === period) clear();
      else lock(period);
    },
    onKeyDown(event: KeyboardEvent<HTMLButtonElement>) {
      if (event.key === "Escape" && cursor) {
        event.stopPropagation();
        clear();
        return;
      }
      const index =
        event.key === "Home"
          ? 0
          : event.key === "End"
            ? last
            : event.key === "ArrowLeft"
              ? Math.max(0, selected - 1)
              : event.key === "ArrowRight"
                ? Math.min(last, selected + 1)
                : undefined;
      if (index === undefined) return;
      event.preventDefault();
      event.stopPropagation();
      const period = periods[index];
      if (period !== undefined) (cursor?.locked ? lock : preview)(period);
    },
  };
}
