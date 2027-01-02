import { fillCopy, SHARED_COPY } from "@cubby/schemas/values/shared-copy";
import { cn } from "cn";
import { type CSSProperties, type ReactNode, useId } from "react";

import { formatCount } from "~/lib/number-format";
import { ChevronRightIcon } from "~/ui/icons/chevron-right.gen";

import { PRECEDENCE_LAYERS, type PrecedenceLayer } from "./precedence-layers";

/**
 * One check's share of a record's score. `pass` earns its points, `gap`
 * holds them back (a `defect` gap is the urgent kind), `exempt` is outside
 * the denominator, and `diagnostic` never counted.
 */
export type ContributionState =
  | "pass"
  | "gap"
  | "essential_gap"
  | "defect"
  | "exempt"
  | "diagnostic";

export type ScoreSegment = {
  key: string;
  state: Exclude<ContributionState, "diagnostic"> | "unassessed";
  label: string;
  /** Relative width; reflects check tier weight (3/2/1). */
  weight?: number;
};

const COPY = SHARED_COPY.qualityCheck;

const SEGMENT_FILL: Record<ScoreSegment["state"], string> = {
  pass: "bg-positive",
  // Hollow always means something is still owed (`ProgressMeter`).
  gap: "bg-warning/22 ring-[1.5px] ring-warning ring-inset",
  essential_gap: "bg-urgency",
  defect: "bg-destructive",
  exempt: "bg-muted",
  unassessed: "bg-muted",
};

const SEGMENT_STATE_LABEL: Record<ScoreSegment["state"], string> = {
  pass: COPY.passed,
  gap: COPY.missing,
  essential_gap: COPY.missingEssential,
  defect: COPY.problem,
  exempt: COPY.exempt,
  unassessed: "Unassessed",
};

/** Exempt checks read as hatched so the state never rests on color alone. */
const HATCH: CSSProperties = {
  backgroundImage:
    "repeating-linear-gradient(135deg, color-mix(in srgb, var(--muted-foreground) 55%, transparent) 0 1.5px, transparent 1.5px 4px)",
};

/** Each counted check is worth an equal share of 100. */
export const pointsPerCheck = (counted: number): number =>
  counted > 0 ? 100 / counted : 0;

/** A check's weighted share of 100 against the record's total denominator weight. */
export const pointsForWeight = (weight: number, totalWeight: number): number =>
  totalWeight > 0 && weight > 0 ? (100 * weight) / totalWeight : 0;

/** `25`, `14.3`, `8.3`: at most one decimal (golden vector `score-points.json`). */
export const formatPoints = (points: number): string => formatCount(points, 1);

/**
 * The proportional strip of a record's checks: one segment per check (or per
 * grouped run), in the order given. With `onSegmentClick` each segment is a
 * button that names its check; without it the bar is one labelled image.
 */
export function SegmentedScoreBar({
  segments,
  variant = "full",
  label,
  activeKey,
  onSegmentClick,
  className,
}: {
  segments: readonly ScoreSegment[];
  variant?: "full" | "mini";
  label: string;
  activeKey?: string | null;
  onSegmentClick?: (key: string) => void;
  className?: string;
}) {
  const interactive = onSegmentClick !== undefined;
  const mini = variant === "mini";
  if (segments.length === 0)
    return (
      <span
        data-score-bar={variant}
        className={cn(
          "block w-full rounded-full bg-muted",
          mini ? "h-1" : "h-2",
          className,
        )}
      >
        <span className="sr-only">
          {label}: {COPY.noCountedChecks}
        </span>
      </span>
    );
  const frame = cn(
    "m-0 flex w-full min-w-0 items-stretch overflow-hidden border-0 p-0",
    mini ? "h-1.5 gap-px rounded-full" : "h-2.5 gap-0.5 rounded-sm",
    className,
  );
  const drawn = segments.map((segment) => {
    const title = `${segment.label} · ${SEGMENT_STATE_LABEL[segment.state]}`;
    const style: CSSProperties = {
      flexGrow: segment.weight ?? 1,
      flexBasis: 0,
      ...(segment.state === "exempt" ? HATCH : null),
    };
    const fill = cn(
      "min-w-0.5 duration-(--brand-motion-fast) ease-cozy motion-safe:transition-opacity",
      SEGMENT_FILL[segment.state],
      activeKey && activeKey !== segment.key && "opacity-35",
    );
    return interactive ? (
      <button
        key={segment.key}
        type="button"
        data-score-segment={segment.key}
        data-segment-state={segment.state}
        aria-label={title}
        aria-pressed={activeKey === segment.key}
        title={title}
        style={style}
        className={cn(
          fill,
          "cursor-pointer outline-offset-1 hover:opacity-100 focus-visible:outline-2 focus-visible:outline-ring",
        )}
        onClick={() => onSegmentClick(segment.key)}
      />
    ) : (
      <span
        key={segment.key}
        aria-hidden
        data-score-segment={segment.key}
        data-segment-state={segment.state}
        title={title}
        style={style}
        className={fill}
      />
    );
  });
  // Clickable segments are a labelled set of buttons; a static bar is read
  // once by its label.
  return interactive ? (
    <fieldset data-score-bar={variant} aria-label={label} className={frame}>
      {drawn}
    </fieldset>
  ) : (
    <span data-score-bar={variant} className={frame}>
      {drawn}
      <span className="sr-only">{label}</span>
    </span>
  );
}

/** `+pts` earned, `0/pts` held back, or the check's state in words. */
export function ContributionPoints({
  state,
  points,
}: {
  state: ContributionState;
  points: number;
}) {
  const text =
    state === "pass"
      ? `+${formatPoints(points)}`
      : state === "gap" || state === "essential_gap"
        ? `0/${formatPoints(points)}`
        : state === "defect"
          ? points > 0
            ? `0/${formatPoints(points)}`
            : COPY.problem
          : state === "exempt"
            ? COPY.exempt
            : COPY.clean;
  const spoken =
    state === "pass"
      ? fillCopy(COPY.earns, { points: formatPoints(points) })
      : state === "gap" || state === "essential_gap"
        ? fillCopy(COPY.holdsBack, { points: formatPoints(points) })
        : state === "defect"
          ? COPY.forcesProblem
          : state === "exempt"
            ? COPY.exemptFromScore
            : COPY.outsideScore;
  return (
    <span
      data-contribution={state}
      className={cn(
        "font-mono text-xs font-semibold whitespace-nowrap tabular-nums",
        state === "pass"
          ? "text-positive"
          : state === "essential_gap"
            ? "text-urgency"
            : state === "gap"
              ? "text-warning-ink"
              : state === "defect"
                ? "text-destructive"
                : "text-muted-foreground",
      )}
    >
      <span aria-hidden>{text}</span>
      <span className="sr-only">{spoken}</span>
    </span>
  );
}

/** A compact `L1 Override` tag: the layer's ink on its own tinted surface. */
export function LayerTag({
  layer,
  peeled = false,
  full = false,
}: {
  layer: PrecedenceLayer;
  peeled?: boolean;
  full?: boolean;
}) {
  const visual = PRECEDENCE_LAYERS[layer];
  return (
    <span
      data-layer-tag={layer}
      title={`${visual.tag} · ${visual.name}`}
      style={
        peeled
          ? undefined
          : { color: visual.ink, backgroundColor: visual.surface }
      }
      className={cn(
        "inline-flex shrink-0 items-baseline gap-1 rounded-sm px-1 text-2xs leading-4 font-medium whitespace-nowrap",
        peeled && "bg-well text-muted-foreground line-through",
      )}
    >
      <span className="font-mono tabular-nums">{visual.tag}</span>
      <span>{full ? visual.name : visual.short}</span>
    </span>
  );
}

const LEDGER_GRID =
  "grid grid-cols-[minmax(0,1fr)_auto] gap-x-3 gap-y-1 @xl/ledger:grid-cols-[minmax(0,0.9fr)_minmax(0,1fr)_minmax(0,1.3fr)_4.5rem]";

/**
 * The shared four-column hairline grammar: what (field or check), its
 * effective value or status, the precedence chain that decided it, and its
 * score contribution. On a narrow screen the value and chain wrap under the
 * label, and the points stay at the row's end.
 */
export function ContributionLedger({
  children,
  label,
  headings = ["Field / check", "Effective value", "Precedence", "Score"],
  summary,
  className,
}: {
  children: ReactNode;
  label: string;
  headings?: readonly [string, string, string, string];
  /** Compact header strip shown below `@xl/ledger` (e.g. shared rule tag + total). */
  summary?: ReactNode;
  className?: string;
}) {
  return (
    <section
      data-contribution-ledger
      aria-label={label}
      className={cn(
        "@container/ledger min-w-0 overflow-hidden rounded-well border border-border bg-sheet",
        className,
      )}
    >
      {summary ? (
        <div className="flex items-center justify-between gap-2 border-b border-border bg-well/60 px-3 py-1.5 text-2xs text-muted-foreground @xl/ledger:hidden">
          {summary}
        </div>
      ) : null}
      <div aria-hidden className="hidden @xl/ledger:block">
        <div
          className={cn(
            LEDGER_GRID,
            "border-b border-border bg-well/60 px-3 py-1.5 text-2xs font-semibold tracking-wide text-muted-foreground uppercase",
          )}
        >
          {headings.map((heading, index) => (
            <span
              key={heading}
              className={index === 3 ? "text-right" : undefined}
            >
              {heading}
            </span>
          ))}
        </div>
      </div>
      <ul className="m-0 list-none divide-y divide-border p-0">{children}</ul>
    </section>
  );
}

export function ContributionRow({
  rowKey,
  label,
  sublabel,
  value,
  chain,
  contribution,
  expanded = false,
  onToggle,
  highlighted = false,
  dimmed = false,
  children,
}: {
  rowKey: string;
  label: ReactNode;
  sublabel?: ReactNode;
  value: ReactNode;
  chain?: ReactNode;
  contribution: { state: ContributionState; points: number } | null;
  expanded?: boolean;
  onToggle?: () => void;
  highlighted?: boolean;
  dimmed?: boolean;
  /** The inline waterfall and controls, shown while expanded. */
  children?: ReactNode;
}) {
  const expandable = onToggle !== undefined && children !== undefined;
  // Unique per row instance: two open ledgers may share a row key.
  const bodyId = useId();
  return (
    <li
      data-contribution-row={rowKey}
      data-highlighted={highlighted || undefined}
      data-dimmed={dimmed || undefined}
      className={cn(
        "duration-(--brand-motion-fast) ease-cozy motion-safe:transition-colors",
        highlighted && "bg-row-current",
        dimmed && "text-muted-foreground",
      )}
    >
      <div
        className={cn(
          LEDGER_GRID,
          "items-baseline px-3 py-1.5 text-xs @xl/ledger:py-2",
        )}
      >
        <span className="min-w-0">
          {expandable ? (
            <button
              type="button"
              aria-expanded={expanded}
              aria-controls={bodyId}
              onClick={onToggle}
              className={cn(
                "group inline-flex max-w-full items-baseline gap-1 text-left font-medium hover:underline focus-visible:outline-2 focus-visible:outline-ring",
                dimmed ? "text-muted-foreground" : "text-foreground-strong",
              )}
            >
              <ChevronRightIcon
                aria-hidden
                weight="bold"
                className={cn(
                  "size-3 shrink-0 translate-y-0.5 text-muted-foreground duration-(--brand-motion-fast) ease-cozy motion-safe:transition-transform",
                  expanded && "rotate-90",
                )}
              />
              <span className="min-w-0 break-words">{label}</span>
            </button>
          ) : (
            <span
              className={cn(
                "font-medium",
                dimmed ? "text-muted-foreground" : "text-foreground-strong",
              )}
            >
              {label}
            </span>
          )}
          {sublabel ? (
            <span className="hidden truncate text-2xs text-muted-foreground @xl/ledger:block">
              {sublabel}
            </span>
          ) : null}
        </span>
        <span className="col-start-2 row-start-1 text-right @xl/ledger:col-start-4">
          {contribution ? (
            <ContributionPoints
              state={contribution.state}
              points={contribution.points}
            />
          ) : (
            <span className="text-muted-foreground">—</span>
          )}
        </span>
        {/* Narrow (<36rem) Tight Ledger line 2: value + facet on left, variable chain right-aligned. */}
        <div
          className={cn(
            "col-span-2 flex min-w-0 flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5 text-2xs @xl/ledger:contents @xl/ledger:text-xs",
            expandable && "ps-4 @xl/ledger:ps-0",
          )}
        >
          <span
            className={cn(
              "inline-flex min-w-0 flex-wrap items-baseline gap-x-1 break-words tabular-nums @xl/ledger:col-span-1 @xl/ledger:col-start-2 @xl/ledger:row-start-1",
              dimmed ? "text-muted-foreground" : "text-foreground",
            )}
          >
            {value}
            {sublabel ? (
              <span className="text-muted-foreground @xl/ledger:hidden">
                <span aria-hidden>· </span>
                {sublabel}
              </span>
            ) : null}
          </span>
          {chain ? (
            <span className="inline-flex min-w-0 flex-wrap items-center gap-1 @xl/ledger:col-span-1 @xl/ledger:col-start-3 @xl/ledger:row-start-1">
              {chain}
            </span>
          ) : null}
        </div>
      </div>
      {expandable && expanded ? (
        <div
          id={bodyId}
          data-contribution-detail={rowKey}
          className="grid gap-2 border-t border-dashed border-border bg-muted/40 px-3 py-2 ps-7 text-xs"
        >
          {children}
        </div>
      ) : null}
    </li>
  );
}
