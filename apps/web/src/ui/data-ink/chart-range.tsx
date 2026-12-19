import { useId, useState, type ComponentProps } from "react";

type ChartRangeProps = Omit<ComponentProps<"input">, "type"> & {
  announce?: boolean;
};

/**
 * Native range input for chart scrubbing whose meaningful `aria-valuetext` is
 * mirrored into a visually hidden description linked via `aria-describedby`.
 *
 * Chromium's accessibility tree exposes the raw numeric `value` for native
 * `<input type="range">` even when `aria-valuetext` is set. Preserving
 * `aria-valuetext` keeps native semantics on platforms that honor it while the
 * linked description exposes the human-readable reading, period, and lock
 * status in Chromium. Polite live announcements are enabled only while the
 * range holds focus so pointer hovers, streaming ticks, and sibling sliders
 * stay quiet.
 */
export function ChartRange({
  "aria-describedby": ariaDescribedBy,
  "aria-valuetext": ariaValueText,
  announce = true,
  disabled,
  onFocus,
  onBlur,
  ...rest
}: ChartRangeProps) {
  const descriptionId = useId();
  const [focused, setFocused] = useState(false);
  const hasDescription = Boolean(ariaValueText);
  const live = announce && focused && !disabled;
  const describedBy =
    [ariaDescribedBy, hasDescription ? descriptionId : undefined]
      .filter(Boolean)
      .join(" ") || undefined;

  return (
    <>
      <input
        {...rest}
        type="range"
        disabled={disabled}
        aria-valuetext={ariaValueText}
        aria-describedby={describedBy}
        onFocus={(event) => {
          setFocused(true);
          onFocus?.(event);
        }}
        onBlur={(event) => {
          setFocused(false);
          onBlur?.(event);
        }}
      />
      <span
        id={descriptionId}
        className="sr-only"
        aria-live={live ? "polite" : undefined}
        aria-atomic={live ? "true" : undefined}
      >
        {ariaValueText ?? ""}
      </span>
    </>
  );
}
