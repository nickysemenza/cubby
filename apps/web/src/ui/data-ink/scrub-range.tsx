import { ChartRange } from "./chart-range";
import { cursorIndex, scrubKeyDown, type SeriesCursor } from "./series-cursor";

/**
 * The keyboard twin of a canvas chart's pointer scrub: a visually hidden
 * native range over the chart's buckets. Arrows and Home/End move the shared
 * cursor, Enter locks, Escape clears; `valueText` is mirrored into both
 * `aria-valuetext` and an accessible description so screen readers hear it
 * across platforms. Style the chart's wrapper with
 * `has-[input:focus-visible]:ring-2`.
 */
export function ScrubRange({
  periods,
  selection,
  label,
  valueText,
  focusIndex,
}: {
  periods: readonly string[];
  selection: SeriesCursor;
  label: string;
  valueText: string;
  /** Bucket a keyboard focus previews first; defaults to the last. */
  focusIndex?: number;
}) {
  const index = cursorIndex(selection, periods);
  const last = Math.max(0, periods.length - 1);
  return (
    <ChartRange
      className="sr-only"
      min={0}
      max={last}
      step={1}
      value={index < 0 ? (focusIndex ?? last) : index}
      disabled={periods.length === 0}
      aria-label={label}
      aria-valuetext={valueText}
      aria-keyshortcuts="ArrowLeft ArrowRight Home End Enter Escape"
      onKeyDown={(event) =>
        scrubKeyDown(event, { periods, selection, lockOnEnter: true })
      }
      onChange={(event) => {
        const key = periods[event.currentTarget.valueAsNumber];
        if (key === undefined) return;
        if (selection.cursor?.locked) selection.lock(key);
        else selection.preview(key);
      }}
      onFocus={(event) => {
        const key = periods[focusIndex ?? last];
        if (
          key !== undefined &&
          !selection.cursor &&
          event.currentTarget.matches(":focus-visible")
        )
          selection.preview(key);
      }}
      onBlur={selection.leave}
    />
  );
}
