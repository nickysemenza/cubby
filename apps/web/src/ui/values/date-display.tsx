import { cn } from "cn";
import { type ReactNode, useContext, useId, useRef, useState } from "react";

import {
  formatCompactRelative,
  formatInstant,
  formatRelative,
  formatTimestamp,
} from "~/lib/date-format";
import { dateSpanParts, stackedDateSpan, yearMark } from "~/lib/date-span";
import { householdLocalDate } from "~/lib/household-date";
import { useDisplayNow } from "~/ui/hooks/use-display-now";
import { Tooltip, TooltipContent } from "~/ui/primitives/tooltip";
import { useCompactFacts } from "~/ui/records/facts";
import {
  DenseCellContext,
  StackedValue,
  useDenseCell,
} from "~/ui/values/stacked-value";

type DateDisplayProps = {
  className?: string;
  /** Defaults to the compact, two-line form inside a desktop table cell. */
  stacked?: boolean;
  /**
   * A row in a list that prints its day elsewhere: `time` prints only the clock time, `day` the
   * day and time; both keep the relative distance in the tooltip instead of inline.
   */
  clock?: "time" | "day";
  /**
   * The date is an open record's deadline: once its last day has passed it
   * reads destructive and its distance says "overdue" instead of "ago".
   */
  due?: boolean;
} & (
  | { timestamp: string | Date | number; start?: never; end?: never }
  | { start: string | null; end?: string | null; timestamp?: never }
);

/** "yesterday" / "5d ago" as a deadline's distance: "1d overdue" / "5d overdue". */
function overdueDistance(relative: string): string {
  return relative
    .replace(/^yesterday$/, "1d overdue")
    .replace(/ ago$/, " overdue");
}

function DateContents({
  primary,
  secondary,
  stacked,
  overdue = false,
}: {
  primary: string;
  secondary: string | null;
  stacked: boolean;
  overdue?: boolean;
}) {
  if (stacked)
    return (
      <StackedValue
        primary={primary}
        secondary={secondary}
        secondaryClassName={overdue ? "text-destructive" : undefined}
        suppressSecondaryHydrationWarning
      />
    );
  return (
    <>
      <span className="tabular-nums">{primary}</span>
      {secondary && (
        <span
          className={overdue ? "text-destructive" : "text-muted-foreground"}
          suppressHydrationWarning
        >
          {" · "}
          {secondary}
        </span>
      )}
    </>
  );
}

/** The tooltip's text, formatted only once it mounts. */
function ExactInstant({
  date,
  relativeTo,
}: {
  date: Date;
  relativeTo: number | null;
}) {
  return (
    <>
      <p>{formatInstant(date, "timestampExact")}</p>
      {relativeTo !== null && (
        <p className="opacity-70" suppressHydrationWarning>
          {formatRelative(date, relativeTo)}
        </p>
      )}
    </>
  );
}

/**
 * An instant's button whose exact time shows in a tooltip. Every timestamp
 * cell of a table draws one, so at rest it is the button alone: the tooltip
 * mounts beside it on the first hover or keyboard focus, never while the
 * table scrolls, and the button itself never remounts, so focus stays put.
 */
function InstantButton({
  label,
  className,
  children,
  tip,
}: {
  label: string;
  className: string;
  children: ReactNode;
  tip: ReactNode;
}) {
  const buttonRef = useRef<HTMLButtonElement>(null);
  const tooltipId = useId();
  const [mounted, setMounted] = useState(false);
  const [open, setOpen] = useState(false);
  const show = () => {
    setMounted(true);
    setOpen(true);
  };
  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        aria-label={label}
        aria-describedby={open ? tooltipId : undefined}
        suppressHydrationWarning
        className={className}
        onPointerEnter={(event) => {
          if (event.pointerType === "touch") return;
          if (event.currentTarget.closest("[data-table-scrolling]")) return;
          show();
        }}
        onPointerLeave={() => setOpen(false)}
        onFocus={(event) => {
          if (event.currentTarget.matches(":focus-visible")) show();
        }}
        onBlur={() => setOpen(false)}
      >
        {children}
      </button>
      {mounted && (
        <Tooltip
          lazy={false}
          open={open}
          onOpenChange={(next) => {
            if (!next) setOpen(false);
          }}
        >
          <TooltipContent anchor={buttonRef} id={tooltipId} role="tooltip">
            {tip}
          </TooltipContent>
        </Tooltip>
      )}
    </>
  );
}

/** Record dates and instants share one full/compact presentation on every surface. */
export function DateDisplay(props: DateDisplayProps) {
  const now = useDisplayNow() ?? Date.now();
  const today = householdLocalDate(new Date(now));
  const stacked = useDenseCell(props.stacked);
  const inCell = useContext(DenseCellContext) !== null;
  // A compact fact list is narrow: an instant reads "Nov 11, 4:25 PM" on one
  // line, its distance in the tooltip.
  const compactFact = useCompactFacts();

  if (props.timestamp === undefined) {
    const full = dateSpanParts(props.start, props.end ?? null, today);
    const span = stacked
      ? stackedDateSpan(props.start, props.end ?? null, today)
      : { primary: full.label, secondary: full.relative };
    const last = props.end ?? props.start;
    const overdue = props.due === true && last !== null && last < today;
    // A compact fact keeps the day on one line; its distance stays in the
    // title unless the date is overdue.
    const parts = overdue
      ? {
          ...span,
          secondary: span.secondary && overdueDistance(span.secondary),
        }
      : compactFact && !stacked
        ? { ...span, secondary: null }
        : span;
    const relative =
      overdue && full.relative ? overdueDistance(full.relative) : full.relative;
    return (
      <span
        className={cn(overdue && "text-destructive", props.className)}
        data-overdue={overdue ? "" : undefined}
        title={relative ? `${full.label} · ${relative}` : full.label}
      >
        <DateContents {...parts} stacked={stacked} overdue={overdue} />
      </span>
    );
  }

  const date = new Date(props.timestamp);
  if (Number.isNaN(date.getTime()))
    return <span className={props.className}>Invalid Date</span>;
  const relative = stacked
    ? formatCompactRelative(date, now)
    : formatRelative(date, now);
  // A list cell's instant is its age alone ("15h", "now"); the day and exact
  // time stay in the tooltip and accessible name.
  if (stacked && inCell && !props.clock)
    return (
      <InstantButton
        label={formatTimestamp(date, now)}
        className={cn(
          "block max-w-full min-w-0 cursor-default truncate text-left tabular-nums",
          props.className,
        )}
        tip={<ExactInstant date={date} relativeTo={null} />}
      >
        <time dateTime={date.toISOString()} suppressHydrationWarning>
          {relative.replace(/ ago$/, "")}
        </time>
      </InstantButton>
    );
  const year = formatInstant(date, "monthYear").slice(-4);
  const clock =
    props.clock && !stacked
      ? props.clock
      : compactFact && !stacked
        ? "day"
        : null;
  const secondary = clock
    ? null
    : stacked && year !== today.slice(0, 4)
      ? `${yearMark(year)} · ${relative}`
      : relative;
  const primary = formatInstant(
    date,
    clock === "time"
      ? "clock"
      : clock === "day"
        ? year === today.slice(0, 4)
          ? "monthDayTime"
          : "dateShortTime"
        : stacked
          ? "monthDay"
          : "dateShortTime",
  );

  return (
    <InstantButton
      label={formatTimestamp(date, now)}
      className={cn(
        "cursor-default text-left",
        clock && "tabular-nums",
        stacked
          ? "block max-w-full min-w-0"
          : "inline-block max-w-full min-w-0 align-baseline whitespace-normal",
        props.className,
      )}
      tip={<ExactInstant date={date} relativeTo={clock ? now : null} />}
    >
      <time dateTime={date.toISOString()}>
        <DateContents
          primary={primary}
          secondary={secondary}
          stacked={stacked}
        />
      </time>
    </InstantButton>
  );
}
