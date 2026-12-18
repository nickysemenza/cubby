import {
  createContext,
  createElement,
  useContext,
  useId,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type FocusEvent,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
  type ReactNode,
  type SetStateAction,
} from "react";

/** The active bucket: a period key, whether a click or Enter locked it, and
 * which surface last moved it (so another surface's pointer leave does not
 * clear it). */
export type SeriesCursorState = {
  period: string;
  locked: boolean;
  sourceId?: string;
} | null;

interface SeriesCursorContextValue {
  periods: readonly string[];
  cursor: SeriesCursorState;
  setCursor: Dispatch<SetStateAction<SeriesCursorState>>;
}

const SeriesCursorContext = createContext<SeriesCursorContextValue | null>(
  null,
);

/**
 * One React-owned cursor for every chart, sparkline, KPI readout and lane
 * header beneath it. `periods` is the whole shared axis (bucket keys or
 * observation dates). A cursor whose period leaves the axis is dropped; a
 * sparse row that lacks the period keeps the cursor and shows no value.
 */
export function SeriesCursorProvider({
  periods,
  children,
}: {
  periods: readonly string[];
  children: ReactNode;
}) {
  const [cursor, setCursor] = useState<SeriesCursorState>(null);
  if (cursor && !periods.includes(cursor.period)) setCursor(null);
  const value = useMemo(
    () => ({ periods, cursor, setCursor }),
    [periods, cursor],
  );
  return createElement(SeriesCursorContext.Provider, { value }, children);
}

/** The nearest provider's axis and cursor, or null when standalone. */
export function useSeriesCursorContext() {
  return useContext(SeriesCursorContext);
}

/** Share one cursor across comparable series. Keys are observation dates or
 * bucket labels, never offsets into another row's (possibly sparse) data.
 *
 * Inside a `SeriesCursorProvider` the cursor is the provider's; standalone it
 * is local state checked against `hasPeriod`. */
export function useSeriesCursor(
  hasPeriod: (period: string) => boolean,
  options?: { sourceId?: string },
) {
  const shared = useContext(SeriesCursorContext);
  const [local, setLocal] = useState<SeriesCursorState>(null);
  const autoId = useId();
  const sourceId = options?.sourceId ?? autoId;
  // Check the whole axis. A sparse peer can legitimately lack the selected date.
  if (!shared && local && !hasPeriod(local.period)) setLocal(null);
  const cursor = shared ? shared.cursor : local;
  const setCursor = shared ? shared.setCursor : setLocal;
  const touch = useRef<{ id: number; start: number; dragging: boolean } | null>(
    null,
  );
  return {
    touch,
    cursor,
    sourceId,
    shared: shared !== null,
    preview(period: string) {
      setCursor((current) =>
        current?.locked ||
        (current?.period === period && current.sourceId === sourceId)
          ? current
          : { period, locked: false, sourceId },
      );
    },
    lock(period: string) {
      setCursor({ period, locked: true, sourceId });
    },
    leave() {
      setCursor((current) =>
        !current ||
        current.locked ||
        (current.sourceId !== undefined && current.sourceId !== sourceId)
          ? current
          : null,
      );
    },
    clear() {
      setCursor(null);
    },
  };
}

export type SeriesCursor = ReturnType<typeof useSeriesCursor>;

/** Index of the cursor's period in `periods`, or -1 (no cursor, or a sparse
 * row without that period). */
export function cursorIndex(
  selection: Pick<SeriesCursor, "cursor">,
  periods: readonly string[],
): number {
  return selection.cursor ? periods.indexOf(selection.cursor.period) : -1;
}

/**
 * Keyboard scrubbing shared by every cursor surface: ArrowLeft/ArrowRight
 * step, Home/End jump, Escape clears. A locked cursor stays locked while it
 * moves. With `lockOnEnter` (surfaces that are not buttons), Enter toggles
 * the lock like a click. Returns true when the key was handled.
 */
export function scrubKeyDown(
  event: KeyboardEvent<HTMLElement>,
  {
    periods,
    selection,
    lockOnEnter = false,
  }: {
    periods: readonly string[];
    selection: Pick<SeriesCursor, "cursor" | "preview" | "lock" | "clear">;
    lockOnEnter?: boolean;
  },
): boolean {
  const { cursor } = selection;
  if (event.key === "Escape") {
    if (!cursor) return false;
    event.stopPropagation();
    selection.clear();
    return true;
  }
  const last = periods.length - 1;
  if (last < 0) return false;
  // A sparse row lacking the cursor's period steps from its own start.
  const selected = cursor ? periods.indexOf(cursor.period) : last;
  if (lockOnEnter && event.key === "Enter") {
    const period = periods[selected < 0 ? last : selected];
    if (period === undefined) return false;
    event.preventDefault();
    event.stopPropagation();
    if (cursor?.locked && cursor.period === period) selection.clear();
    else selection.lock(period);
    return true;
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
  if (index === undefined) return false;
  event.preventDefault();
  event.stopPropagation();
  const period = periods[index];
  if (period !== undefined)
    (cursor?.locked ? selection.lock : selection.preview)(period);
  return true;
}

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
      scrubKeyDown(event, { periods, selection });
    },
  };
}
