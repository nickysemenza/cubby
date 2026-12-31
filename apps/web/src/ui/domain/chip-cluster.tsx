import { cn } from "cn";
import { type ReactNode, useLayoutEffect, useRef, useState } from "react";

import { CheckIcon } from "~/ui/icons/check.gen";
import { Button } from "~/ui/primitives/button";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "~/ui/primitives/popover";
import { Row } from "~/ui/surfaces/row";

const CLUSTER_MAX_HEIGHT = "max-h-(--table-row-height)";

/**
 * One chip. `label` is its plain name for titles and the "+N" accessible
 * name; `overflow` replaces `node` in the "+N" popover list.
 */
export type ChipClusterItem = {
  key: string;
  label?: string;
  node: ReactNode;
  overflow?: ReactNode;
};

const labelsOf = (items: readonly ChipClusterItem[]) =>
  items.flatMap((item) => (item.label ? [item.label] : []));

/** Two 12px chip lines and their 2px gap fit inside a 32px table row. */
const MAX_LINES = 2;
/** The cluster's line gap (`gap-y-0.5`). */
const LINE_GAP_PX = 2;
/** The cluster's column gap (`gap-x-1`). */
const CHIP_GAP_PX = 4;

/**
 * Lines that fit the row for chips this tall. Regression: 20px pills wrapped
 * to a second line that the 32px cell clipped through the middle, because
 * only 12px chips fit two lines.
 */
const chipLinesThatFit = (chipHeight: number, lines: number, budget: number) =>
  Math.max(
    1,
    Math.min(
      lines,
      Math.floor((budget + LINE_GAP_PX) / (chipHeight + LINE_GAP_PX)),
    ),
  );

/**
 * Chips that wrap to at most two lines inside a fixed-height table row, then
 * count the rest as "+N" whose title names them. A single-line cluster used
 * to cut every chip to "Groce…", "Kitc…", "P…".
 *
 * `lines={1}` keeps one line: the first chip, then "+N" whose tooltip names
 * the rest (Impact labels, badge lists).
 *
 * `data-cell-wrap` keeps column fitting from sizing the column to every chip
 * on one line; the column fits the first chip and the rest wrap.
 */
export function ChipCluster({
  items,
  more = 0,
  limit = null,
  leading,
  trailing,
  renderOverflow,
  lines = MAX_LINES,
  className,
}: {
  items: readonly ChipClusterItem[];
  /** Replaces the plain "+N" text, e.g. with a disclosure listing the hidden
   * items; its node must stay as narrow as "+N" for the fit to hold. */
  renderOverflow?: (
    hidden: readonly ChipClusterItem[],
    count: number,
  ) => ReactNode;
  /** Items past a bounded preview's `items`; they count toward "+N". */
  more?: number;
  /** A declared most-chips bound; the rest count toward "+N" as well. */
  limit?: number | null;
  /** Most chip lines; chips taller than half the row get one regardless. */
  lines?: 1 | 2;
  /** Muted state word before the chips ("Partial"). */
  leading?: ReactNode;
  /** After the chips, on the same lines ("View all"). */
  trailing?: ReactNode;
  className?: string;
}) {
  const ref = useRef<HTMLSpanElement>(null);
  const [dimensions, setDimensions] = useState("");
  const hasLeading = Boolean(leading);
  const hasTrailing = Boolean(trailing);
  const all = Math.min(items.length, limit ?? items.length);
  const needsFit = all > 1;
  // Anything that changes a chip's or the "+N" badge's width starts over from
  // every chip: a renamed label under the same key, or a new `more` count.
  const layoutKey = needsFit
    ? [
        dimensions,
        hasLeading,
        hasTrailing,
        lines,
        all,
        more,
        ...items.flatMap((item) => [item.key, item.label ?? ""]),
      ].join("\u0000")
    : "";
  const [fit, setFit] = useState({ key: layoutKey, shown: all });
  const shown =
    needsFit && fit.key === layoutKey ? Math.min(fit.shown, all) : all;

  useLayoutEffect(() => {
    const element = ref.current;
    if (!needsFit || !element) return;
    const controls = [
      ...element.querySelectorAll<HTMLElement>(":scope > [data-chip-control]"),
    ];
    const measure = () => {
      setDimensions(
        [
          element.clientWidth,
          ...controls.flatMap((node) => [node.offsetWidth, node.offsetHeight]),
        ].join(":"),
      );
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    for (const control of controls) observer.observe(control);
    return () => observer.disconnect();
  }, [needsFit, hasLeading, hasTrailing]);

  useLayoutEffect(() => {
    const element = ref.current;
    if (shown <= 1 || !element) return;
    const parts = [...element.children].filter(
      (child): child is HTMLElement => child instanceof HTMLElement,
    );
    // Flex items on the same line share a center even at different heights.
    const chips: Array<{ element: HTMLElement; height: number }> = [];
    let chipHeight = 0;
    let used = 0;
    let lineCenter = Number.NEGATIVE_INFINITY;
    for (const part of parts) {
      const height = part.offsetHeight;
      const center = part.offsetTop + height / 2;
      if (center > lineCenter + 1) {
        lineCenter = center;
        used++;
      }
      if (part.hasAttribute("data-chip")) {
        chips.push({ element: part, height });
        chipHeight = Math.max(chipHeight, height);
      }
    }
    // The painted budget (`CLUSTER_MAX_HEIGHT`): one row height, so one chip
    // line in Compact and up to two in Comfortable.
    const height = element.clientHeight;
    const allowed = chipLinesThatFit(chipHeight, lines, height);
    const available = element.clientWidth;
    const horizontalOverflow =
      allowed === 1 && element.scrollWidth > available + 1;
    const verticalOverflow = element.scrollHeight > height + 1;
    if (used <= allowed && !verticalOverflow && !horizontalOverflow) return;

    // Pack the prefix once, reserving room for the badge and trailing control.
    // If the badge is new, the next pass can reserve its actual painted width.
    const hasLeading = parts[0]?.hasAttribute("data-chip") === false;
    const suffix = parts
      .slice(chips.length + Number(hasLeading))
      .map((part) => part.offsetWidth);
    let room = hasLeading
      ? available - (parts[0]?.offsetWidth ?? 0) - CHIP_GAP_PX
      : available;
    // Leading or trailing content can make two otherwise short lines too tall.
    let remainingLines = verticalOverflow && used <= allowed ? 1 : allowed;
    const fitsSuffix = (space: number, linesLeft: number) => {
      for (const width of suffix) {
        if (width > space) {
          if (linesLeft <= 1 || width > available) return false;
          linesLeft--;
          space = available;
        }
        space -= width + CHIP_GAP_PX;
      }
      return true;
    };
    let fitting = 0;
    for (const { element: chip, height: chipSize } of chips) {
      if (chipSize > height + 1) break;
      const width = horizontalOverflow
        ? Math.max(chip.offsetWidth, chip.scrollWidth)
        : chip.offsetWidth;
      if (width > room) {
        if (remainingLines <= 1 || width > available) break;
        remainingLines--;
        room = available;
      }
      room -= width + CHIP_GAP_PX;
      if (!fitsSuffix(room, remainingLines)) break;
      fitting++;
    }
    // Keep the first named chip visible even when it needs to truncate.
    setFit({
      key: layoutKey,
      shown: Math.max(1, Math.min(fitting, shown - 1)),
    });
  }, [shown, layoutKey, lines]);

  const hidden = items.slice(shown);
  const count = hidden.length + more;
  return (
    <span
      ref={ref}
      data-cell-wrap=""
      // The "+N" popover lists what is hidden; the native title only covers
      // a lone truncated chip, so the two never stack on one hover.
      title={count === 0 ? labelsOf(items).join(", ") || undefined : undefined}
      className={cn(
        CLUSTER_MAX_HEIGHT,
        "flex min-w-0 flex-wrap content-center items-center gap-x-1 gap-y-0.5 overflow-hidden leading-3 whitespace-normal",
        (shown === 1 || lines === 1) && "flex-nowrap",
        className,
      )}
    >
      {leading && (
        <span
          data-chip-control=""
          className="shrink-0 text-xs text-muted-foreground"
        >
          {leading}
        </span>
      )}
      {items.slice(0, shown).map((item) => (
        <span
          key={item.key}
          data-chip=""
          title={count > 0 ? item.label : undefined}
          className={cn(
            // The chip shrinks with its box, so its own text ellipsizes
            // instead of the box cutting it mid-letter.
            "flex max-w-full min-w-0 *:max-w-full *:min-w-0 *:shrink",
            shown === 1 && cn(CLUSTER_MAX_HEIGHT, "overflow-hidden"),
          )}
        >
          {item.node}
        </span>
      ))}
      {count > 0 &&
        (renderOverflow ? (
          <span data-chip-overflow="" className="flex shrink-0">
            {renderOverflow(hidden, count)}
          </span>
        ) : (
          <OverflowCount hidden={hidden} count={count} />
        ))}
      {trailing && (
        <span data-chip-control="" className="shrink-0 text-xs">
          {trailing}
        </span>
      )}
    </span>
  );
}

/**
 * "+N" for the chips that did not fit. It opens a popover listing them by
 * tap, click or keyboard; hover alone never holds the only path. A bounded
 * preview's uncounted remainder (`more`) is stated, not invented.
 */
function OverflowCount({
  hidden,
  count,
}: {
  hidden: readonly ChipClusterItem[];
  count: number;
}) {
  const unnamed = count - hidden.length;
  const names = labelsOf(hidden);
  const spoken = [...names, ...(unnamed > 0 ? [`${unnamed} more`] : [])].join(
    ", ",
  );
  return (
    <Popover>
      <PopoverTrigger
        openOnHover
        closeDelay={150}
        render={
          <button
            type="button"
            data-chip-overflow=""
            aria-label={spoken ? `${count} more: ${spoken}` : `${count} more`}
            // Rows open their preview on click; the list opens instead.
            onClick={(event) => event.stopPropagation()}
            // `::after` grows the 16px badge to a 24px desktop and 44px phone target.
            className="relative shrink-0 cursor-pointer rounded-chip bg-fill-2 px-1 py-0.5 font-mono text-xs leading-3 text-foreground-secondary tabular-nums outline-none after:absolute after:-inset-1 hover:bg-fill-3 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring max-md:after:-inset-3.5"
          />
        }
      >
        +{count}
      </PopoverTrigger>
      <PopoverContent side="bottom" className="w-auto max-w-xs p-2">
        <ul className="flex flex-col gap-1">
          {hidden.map((item) => (
            <li key={item.key} className="flex min-w-0">
              {item.overflow ?? item.node}
            </li>
          ))}
          {unnamed > 0 ? (
            <li className="text-xs text-muted-foreground">{unnamed} more</li>
          ) : null}
        </ul>
      </PopoverContent>
    </Popover>
  );
}

/** Multi-select toggle chip row behind activity timeline and quality filters. */
export function FilterChipGroup<Value extends string>({
  label,
  options,
  selected,
  onToggle,
  formatLabel = (v) => v,
}: {
  label: string;
  options: readonly Value[];
  selected: ReadonlySet<Value>;
  onToggle: (value: Value) => void;
  /** What a chip shows for its value; defaults to the value itself. */
  formatLabel?: (value: Value) => ReactNode;
}) {
  if (options.length === 0) return null;

  return (
    <Row as="fieldset" align="center" wrap gap="sm">
      <legend className="text-xs font-medium text-muted-foreground">
        {label}:
      </legend>
      {options.map((option) => {
        const active = selected.has(option);
        return (
          <Button
            key={option}
            type="button"
            onClick={() => onToggle(option)}
            aria-pressed={active}
            variant="outline"
            size="sm"
            className={cn(
              active &&
                "border-link/40 bg-link-surface font-medium text-link hover:border-link/60 hover:bg-link-surface hover:text-link",
            )}
          >
            {active ? <CheckIcon aria-hidden className="size-3" /> : null}
            {formatLabel(option)}
          </Button>
        );
      })}
    </Row>
  );
}
