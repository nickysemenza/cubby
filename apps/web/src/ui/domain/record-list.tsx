import type { ReportRowState } from "@cubby/schemas/entity-report";
import { cn } from "cn";
import {
  createContext,
  type CSSProperties,
  type MouseEventHandler,
  type ReactNode,
  useContext,
  useMemo,
} from "react";

import { ChevronRightIcon } from "~/ui/icons/chevron-right.gen";
import { InlineLoadFailure } from "~/ui/primitives/error-display";
import { Skeleton } from "~/ui/primitives/skeleton";
import { Disclosure } from "~/ui/surfaces/disclosure";

import { type Fact, factColumnStyle, Facts } from "./facts";
import {
  Ledger,
  LedgerCell,
  LedgerRow,
  useInLedger,
  useInLedgerRow,
} from "./ledger";

import "./record-list.css";

export type RecordTone = "positive" | "warning" | "destructive" | "muted";

/** One aligned fact column of a columnar `RecordList`; rows supply `facts` keyed by `id`. */
export type RecordColumn = { id: string; label: string };

// Grid lines: 1 leading, 2 primary, 3 secondary, then one per column, then
// trailing and actions.
const FIRST_FACT_COLUMN = 4;

const RecordColumnsContext = createContext<ReadonlyMap<string, number> | null>(
  null,
);

/**
 * Columns in first-seen order across rows' facts, for lists whose columns are
 * whatever their rows say rather than a fixed declaration.
 */
export function recordColumnsOf(
  rows: readonly { facts?: readonly Fact[] | undefined }[],
): RecordColumn[] {
  const columns = new Map<string, string>();
  for (const row of rows)
    for (const fact of row.facts ?? []) {
      const id = fact.id ?? fact.label;
      if (!columns.has(id)) columns.set(id, fact.label);
    }
  return [...columns].map(([id, label]) => ({ id, label }));
}

/** Query state a list renders before its rows; loading and failure never read as empty. */
export type RecordListState =
  | { status: "pending"; rows?: number }
  | { status: "error"; error: unknown; title: string; onRetry?: () => void }
  | { status: "success" };

/**
 * Every read-only record list on detail pages: a records `Ledger` with compact
 * rows, optional groups, a timeline variant and shared trailing formats.
 * Interactive record work stays in RTable.
 */
export function RecordList({
  variant = "plain",
  state = { status: "success" },
  empty,
  footer,
  columns,
  children,
  className,
  ...props
}: {
  variant?: "plain" | "timeline";
  /**
   * Align rows' `facts` into these columns under one header. Below 40rem the
   * header hides and each row's facts wrap inline with their labels.
   */
  columns?: readonly RecordColumn[];
  state?: RecordListState;
  /** Rendered instead of the ledger when the loaded list has no rows. */
  empty?: ReactNode;
  footer?: ReactNode;
  children?: ReactNode;
  className?: string;
  "aria-label"?: string;
  "data-testid"?: string;
}) {
  const columnOf = useMemo(
    () =>
      new Map(
        columns?.map((column, index) => [column.id, FIRST_FACT_COLUMN + index]),
      ),
    [columns],
  );
  if (state.status === "pending")
    return <RecordListSkeleton rows={state.rows ?? 3} />;
  if (state.status === "error")
    return (
      <InlineLoadFailure
        error={state.error}
        title={state.title}
        onRetry={state.onRetry}
      />
    );
  if (empty !== undefined && isEmpty(children))
    return <p className="text-xs/5 text-muted-foreground">{empty}</p>;
  if (columns?.length) {
    const trailing = FIRST_FACT_COLUMN + columns.length;
    // SAFETY: React CSSProperties has no index signature for custom
    // properties; these three are consumed only by ledger.css's columns rules.
    const style = {
      "--ledger-columns": `auto minmax(8rem, 1fr) fit-content(16rem) repeat(${columns.length}, fit-content(14rem)) auto auto`,
      "--ledger-trailing-column": trailing,
      "--ledger-actions-column": trailing + 1,
    } as CSSProperties;
    return (
      <div className="flex w-full min-w-0 flex-col gap-1">
        <Ledger
          variant="columns"
          data-record-list={variant}
          className={className}
          style={style}
          {...props}
        >
          <LedgerRow aria-hidden data-ledger-header>
            {columns.map((column) => (
              <span
                key={column.id}
                data-ledger-column={column.id}
                style={factColumnStyle(columnOf.get(column.id))}
              >
                {column.label}
              </span>
            ))}
          </LedgerRow>
          <RecordColumnsContext.Provider value={columnOf}>
            {children}
          </RecordColumnsContext.Provider>
        </Ledger>
        {footer}
      </div>
    );
  }
  return (
    <div className="flex w-full min-w-0 flex-col gap-1">
      <Ledger data-record-list={variant} className={className} {...props}>
        {children}
      </Ledger>
      {footer}
    </div>
  );
}

const isEmpty = (children: ReactNode) =>
  children === null ||
  children === undefined ||
  children === false ||
  (Array.isArray(children) && children.every(isEmpty));

/** Placeholder rows at the loaded row height, so a section does not jump when data arrives. */
function RecordListSkeleton({ rows }: { rows: number }) {
  return (
    <div
      aria-busy
      aria-label="Loading records"
      className="flex flex-col"
      data-record-list-skeleton
    >
      {Array.from({ length: rows }, (_, index) => (
        <div
          key={index}
          className="flex h-(--table-row-height) items-center gap-3 border-t border-border/60 first:border-t-0"
        >
          <Skeleton className="h-3 w-40" />
          <Skeleton className="h-3 flex-1" />
          <Skeleton className="h-3 w-12" />
        </div>
      ))}
    </div>
  );
}

/**
 * One record row. `primary` is identity (usually an `EntityRefLink`), `secondary`
 * its one-line evidence, `facts` its labelled values (aligned into columns
 * when the list declares `columns`), `trailing` a short muted fact (time,
 * score, hops).
 */
export function RecordRow({
  leading,
  primary,
  secondary,
  facts,
  trailing,
  actions,
  detail,
  clip = true,
  stacked = false,
  className,
  ...props
}: {
  leading?: ReactNode;
  primary: ReactNode;
  secondary?: ReactNode;
  facts?: readonly Fact[];
  trailing?: ReactNode;
  actions?: ReactNode;
  /** Content beneath the row, such as an expanded diff. */
  detail?: ReactNode;
  /** Clip evidence to one line on wide rows; off for text that must wrap in full. */
  clip?: boolean;
  /** Keep non-columnar activity context below a wrapping primary line. */
  stacked?: boolean;
  className?: string;
  "data-testid"?: string;
  onMouseEnter?: MouseEventHandler<HTMLElement>;
  onMouseLeave?: MouseEventHandler<HTMLElement>;
}) {
  const columnOf = useContext(RecordColumnsContext);
  return (
    <LedgerRow
      data-record-stacked={(stacked && !columnOf) || undefined}
      className={className}
      {...props}
    >
      {leading !== undefined ? (
        <LedgerCell slot="leading">{leading}</LedgerCell>
      ) : null}
      <LedgerCell slot="primary" className="flex min-w-0 items-center gap-1">
        {primary}
      </LedgerCell>
      {secondary !== undefined && secondary !== null ? (
        <LedgerCell
          slot="secondary"
          className={cn(
            "text-xs/5 text-muted-foreground",
            clip && "@min-[32rem]/ledger:truncate",
          )}
        >
          {secondary}
        </LedgerCell>
      ) : null}
      {facts?.length ? (
        <LedgerCell as="div" slot="facts">
          <Facts
            layout="inline"
            facts={facts}
            columnOf={columnOf ? (id) => columnOf.get(id) : undefined}
          />
        </LedgerCell>
      ) : null}
      {trailing !== undefined && trailing !== null ? (
        <LedgerCell
          slot="trailing"
          className="text-xs/5 whitespace-nowrap text-muted-foreground"
        >
          {trailing}
        </LedgerCell>
      ) : null}
      {actions !== undefined && actions !== null ? (
        <LedgerCell slot="actions">{actions}</LedgerCell>
      ) : null}
      {detail !== undefined && detail !== null ? (
        <LedgerCell as="div" slot="detail">
          {detail}
        </LedgerCell>
      ) : null}
    </LedgerRow>
  );
}

/** A labelled run of rows: a quiet header with its count, then the rows, then "+N more". */
export function RecordGroup({
  label,
  count,
  trailing,
  more,
  children,
}: {
  label: ReactNode;
  count?: number;
  trailing?: ReactNode;
  more?: ReactNode;
  children: ReactNode;
}) {
  return (
    <>
      <RecordHeading label={label} count={count} trailing={trailing} />
      {children}
      {more}
    </>
  );
}

/** A group or day heading row spanning every column. */
export function RecordHeading({
  label,
  count,
  trailing,
}: {
  label: ReactNode;
  count?: number;
  trailing?: ReactNode;
}) {
  return (
    <LedgerRow data-record-heading>
      <LedgerCell slot="group" as="div">
        <span className="inline-flex min-w-0 items-baseline gap-2">
          <span>{label}</span>
          {count !== undefined ? (
            <span className="font-normal tabular-nums">{count}</span>
          ) : null}
        </span>
        {trailing ? (
          <span className="ml-auto text-2xs font-normal text-muted-foreground">
            {trailing}
          </span>
        ) : null}
      </LedgerCell>
    </LedgerRow>
  );
}

/** The closing row of a ledger of figures: the total, spanning every column. */
export function RecordTotal({ children }: { children: ReactNode }) {
  return (
    <LedgerRow data-record-more>
      <LedgerCell
        slot="group"
        as="div"
        className="text-xs/5 font-medium text-foreground"
      >
        {children}
      </LedgerCell>
    </LedgerRow>
  );
}

/** The "+N more" row closing a truncated group: an in-place reveal. */
export function RecordMore({
  label,
  onClick,
}: {
  label: string;
  onClick: () => void;
}) {
  return (
    <LedgerRow data-record-more>
      <LedgerCell slot="group" as="div">
        <button
          type="button"
          className="inline-flex min-h-6 items-center gap-0.5 text-xs/5 text-muted-foreground underline-offset-2 hover:text-foreground hover:underline focus-visible:text-foreground"
          onClick={onClick}
        >
          {label}
          <ChevronRightIcon aria-hidden className="size-3" />
        </button>
      </LedgerCell>
    </LedgerRow>
  );
}

// Shapes, not only colours, tell marks apart (WCAG 1.4.1): a circle is fine
// or moving, a diamond warns, a square has failed, a hollow ring is skipped.
const CIRCLE = "size-2 rounded-full";
const DIAMOND = "size-[7px] rotate-45 rounded-[1px]";
const SQUARE = "size-[7px] rounded-[1px]";
const RING = "size-2 rounded-full border-[1.5px]";

const TONE_DOT = {
  positive: cn(CIRCLE, "bg-positive"),
  warning: cn(DIAMOND, "bg-warning"),
  destructive: cn(SQUARE, "bg-destructive"),
  muted: cn(RING, "border-muted-foreground/60 bg-sheet"),
} as const satisfies Record<RecordTone, string>;

/** A row state plus `waiting`: work that holds its place without moving (a wait on capacity). */
export type RecordDotState = ReportRowState | "waiting";

/**
 * Each state's mark. Skipped is a hollow ring and not-reached a faint point, so neither reads as a
 * loading spinner; running pulses (record-list.css) and holds a still halo under reduced motion.
 * Waiting is a half-filled ring: the running colour, held in place. Warning is a diamond and
 * failed a square, so no two states differ by colour alone.
 */
const STATE_DOT = {
  done: TONE_DOT.positive,
  running: cn(CIRCLE, "bg-primary"),
  waiting: cn(RING, "border-primary bg-primary/30"),
  warning: TONE_DOT.warning,
  failed: TONE_DOT.destructive,
  skipped: TONE_DOT.muted,
  not_reached: "size-1.5 rounded-full bg-input-border",
} as const satisfies Record<RecordDotState, string>;

/** Visual weight on a timeline rail: `current` anchors the latest event, `milestone` highlights a stage shift, `routine` recedes so intermediate hops stay quiet. */
export type RecordDotEmphasis = "current" | "milestone" | "routine";

const EMPHASIS_DOT = {
  current: "size-[9px] rounded-full bg-info",
  milestone: "size-2 rounded-full border-2 border-positive bg-sheet",
  routine: "size-[7px] rounded-full bg-input-border",
} as const satisfies Record<RecordDotEmphasis, string>;

/**
 * A row's mark with a label that stays readable to assistive tech: a `state` for stage and log
 * rows, a `tone` for a condition, `emphasis` for timeline hierarchy, or a `color` for a category.
 */
export function RecordDot({
  tone,
  state,
  emphasis,
  color,
  label,
  spoken = true,
}: {
  tone?: RecordTone | undefined;
  state?: RecordDotState | undefined;
  emphasis?: RecordDotEmphasis | undefined;
  color?: string | undefined;
  label?: string | undefined;
  /** Off when the row already says the label in visible text, so it is announced once. */
  spoken?: boolean;
}) {
  if (!label) return <span aria-hidden data-record-dot="none" />;
  const markClass =
    emphasis && (state === undefined || state === "done")
      ? EMPHASIS_DOT[emphasis]
      : state
        ? STATE_DOT[state]
        : tone
          ? TONE_DOT[tone]
          : cn(CIRCLE, !color && "bg-foreground/50");
  return (
    <span
      className="flex h-5 items-center justify-center"
      title={label}
      data-record-dot={
        state && state !== "done" ? state : (emphasis ?? state ?? "tone")
      }
    >
      <span
        aria-hidden
        data-record-mark
        className={cn("shrink-0", markClass)}
        style={
          color && !state && !tone && !emphasis
            ? { backgroundColor: color }
            : undefined
        }
      />
      {spoken ? <span className="sr-only">{label}</span> : null}
    </span>
  );
}

/** A collapsible evidence block beneath a row. */
export function RecordDetail({
  summary,
  defaultOpen = false,
  keepFolded = false,
  children,
}: {
  summary: ReactNode;
  defaultOpen?: boolean;
  /** Stay collapsed inside an `Unfolded` page (secondary audit evidence). */
  keepFolded?: boolean;
  children: ReactNode;
}) {
  const inLedger = useInLedger();
  const inLedgerRow = useInLedgerRow();
  const disclosure = (
    <Disclosure
      summary={summary}
      defaultOpen={defaultOpen}
      keepFolded={keepFolded}
      className="text-xs/5"
    >
      {children}
    </Disclosure>
  );
  if (inLedger && !inLedgerRow) {
    return (
      <LedgerRow data-record-detail="">
        <LedgerCell slot="group" as="div">
          {disclosure}
        </LedgerCell>
      </LedgerRow>
    );
  }
  return disclosure;
}
