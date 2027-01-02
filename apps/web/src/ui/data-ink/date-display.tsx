import { cn } from "cn";
import { useContext } from "react";

import {
  formatCompactRelative,
  formatInstant,
  formatRelative,
  formatTimestamp,
} from "~/lib/date-format";
import {
  dateSpanParts,
  stackedDateSpan,
  tightDateSpan,
  yearMark,
} from "~/lib/date-span";
import { useDisplayNow } from "~/lib/hooks/use-display-now";
import { householdLocalDate } from "~/lib/household-date";
import {
  DenseCellContext,
  StackedValue,
  useDenseCell,
} from "~/ui/data-ink/stacked-value";
import { useTightCell } from "~/ui/data-ink/table/cell-fit";
import { useCompactFacts } from "~/ui/domain/facts";
import { NoneValue } from "~/ui/primitives/none-value";
import { LazyTooltip } from "~/ui/primitives/tooltip";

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
   * reads in urgency (terracotta) and its distance says "overdue" instead of "ago".
   */
  due?: boolean;
} & (
  | {
      timestamp: string | Date | number;
      start?: never;
      end?: never;
      prefix?: never;
    }
  | {
      start: string | null;
      end?: string | null;
      /** Leading word attached to the start date (e.g. "From ", "Through "). */
      prefix?: string | null;
      timestamp?: never;
    }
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
        secondaryClassName={overdue ? "text-urgency" : undefined}
        suppressSecondaryHydrationWarning
      />
    );
  // The distance stays whole, so a narrow column breaks the line before
  // "9 days overdue" instead of clipping it. The date itself may still wrap
  // (a large figure on a phone), and a no-break space keeps the "·" on the
  // date's line so a wrap never leads with it.
  const tone = overdue ? "text-urgency" : "text-muted-foreground";
  return (
    <>
      <span className="tabular-nums">
        {primary}
        {secondary && <span className={tone}>{"\u00a0·"}</span>}
      </span>
      {secondary && (
        <>
          {" "}
          <span
            className={cn("whitespace-nowrap", tone)}
            suppressHydrationWarning
          >
            {secondary}
          </span>
        </>
      )}
    </>
  );
}

/** The tooltip's text, formatted only once it mounts. */
function exactInstant(date: Date, relativeTo: number | null) {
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

function resolveCivilDateDisplay(
  start: string | null,
  end: string | null,
  prefix: string,
  today: string,
  stacked: boolean,
  compactFact: boolean,
  due: boolean,
) {
  const full = dateSpanParts(start, end, today);
  const span = stacked
    ? stackedDateSpan(start, end, today)
    : { primary: full.label, secondary: full.relative };
  const prefixedSpan = prefix
    ? { ...span, primary: `${prefix}${span.primary}` }
    : span;
  const last = end ?? start;
  const overdue = due && last !== null && last < today;
  const parts = overdue
    ? {
        ...prefixedSpan,
        secondary:
          prefixedSpan.secondary && overdueDistance(prefixedSpan.secondary),
      }
    : compactFact && !stacked
      ? { ...prefixedSpan, secondary: null }
      : prefixedSpan;
  const relative =
    overdue && full.relative ? overdueDistance(full.relative) : full.relative;
  const fullLabel = `${prefix}${full.label}`;
  const spoken = relative ? `${fullLabel} · ${relative}` : fullLabel;
  return {
    overdue,
    parts,
    spoken,
    ariaLabel: compactFact && !stacked ? spoken : undefined,
  };
}

/** Record dates and instants share one full/compact presentation on every surface. */
export function DateDisplay(props: DateDisplayProps) {
  // oxlint-disable-next-line react/purity -- server and pre-subscription fallback until the shared display clock ticks
  const now = useDisplayNow() ?? Date.now();
  const today = householdLocalDate(new Date(now));
  const stacked = useDenseCell(props.stacked);
  const inCell = useContext(DenseCellContext) !== null;
  const tight = useTightCell() && stacked;
  // A compact fact list is narrow: an instant reads "Nov 11, 4:25 PM" on one
  // line, its distance in the tooltip.
  const compactFact = useCompactFacts();

  if (props.timestamp === undefined) {
    const { overdue, parts, spoken, ariaLabel } = resolveCivilDateDisplay(
      props.start,
      props.end ?? null,
      props.prefix ?? "",
      today,
      stacked,
      compactFact,
      props.due === true,
    );
    if (tight)
      return (
        <LazyTooltip content={spoken}>
          <button
            type="button"
            data-tight-form=""
            data-overdue={overdue ? "" : undefined}
            aria-label={spoken}
            suppressHydrationWarning
            className={cn(
              "block max-w-full min-w-0 cursor-default truncate text-left tabular-nums",
              overdue && "text-urgency",
              props.className,
            )}
          >
            {tightDateSpan(props.start, props.end ?? null, today)}
          </button>
        </LazyTooltip>
      );
    return (
      <span
        className={cn(overdue && "text-urgency", props.className)}
        data-overdue={overdue ? "" : undefined}
        aria-label={ariaLabel}
        title={spoken}
      >
        <DateContents {...parts} stacked={stacked} overdue={overdue} />
      </span>
    );
  }

  const date = new Date(props.timestamp);
  if (Number.isNaN(date.getTime()))
    return <NoneValue className={props.className} />;
  const relative = stacked
    ? formatCompactRelative(date, now)
    : formatRelative(date, now);
  // A list cell's instant is its age alone ("15h", "now"); the day and exact
  // time stay in the tooltip and accessible name.
  if (stacked && inCell && !props.clock)
    return (
      <LazyTooltip content={() => exactInstant(date, null)}>
        <button
          type="button"
          suppressHydrationWarning
          aria-label={formatTimestamp(date, now)}
          className={cn(
            "block max-w-full min-w-0 cursor-default truncate text-left tabular-nums",
            props.className,
          )}
        >
          <time dateTime={date.toISOString()} suppressHydrationWarning>
            {relative.replace(/ ago$/, "")}
          </time>
        </button>
      </LazyTooltip>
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
    <LazyTooltip content={() => exactInstant(date, clock ? now : null)}>
      <button
        type="button"
        suppressHydrationWarning
        aria-label={formatTimestamp(date, now)}
        className={cn(
          "cursor-default text-left",
          clock && "tabular-nums",
          stacked
            ? "block max-w-full min-w-0"
            : "inline-block max-w-full min-w-0 align-baseline whitespace-normal",
          props.className,
        )}
      >
        <time dateTime={date.toISOString()}>
          <DateContents
            primary={primary}
            secondary={secondary}
            stacked={stacked}
          />
        </time>
      </button>
    </LazyTooltip>
  );
}
