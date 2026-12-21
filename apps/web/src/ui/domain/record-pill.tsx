import { cn } from "cn";
import { createContext, type ReactNode, useContext } from "react";

import { useDenseCell } from "~/ui/data-ink/stacked-value";

/**
 * Which optional slots the surrounding surface has room for. A pill never
 * decides this itself: the same record reads differently in prose, in a list
 * of mixed records and under a header that already names its type.
 */
type RecordPillSlots = {
  /** The shortcode prefix, for lists that mix record types. */
  type: boolean;
  /** The muted text after the title. */
  qualifier: boolean;
  /** The record's one declared fact. */
  fact: boolean;
  /** Hold one line and truncate the title, for rows of aligned columns. */
  oneLine: boolean;
};

const HOSTS = {
  /** Detail values and anything undeclared: what the reference already carries. */
  default: { type: false, qualifier: true, fact: true, oneLine: false },
  /** A sentence or note: the pill must not outweigh the words around it. */
  prose: { type: false, qualifier: false, fact: false, oneLine: false },
  /** Lists that mix record types. */
  mixed: { type: true, qualifier: true, fact: true, oneLine: false },
  /**
   * Activity rows: the aligned shortcode column names the type and the mark
   * carries the qualifier, so the pill adds only the fact.
   */
  feed: { type: false, qualifier: false, fact: true, oneLine: true },
  /** Rows whose columns or header already state the type and the facts. */
  columns: { type: false, qualifier: false, fact: false, oneLine: false },
  strip: { type: false, qualifier: false, fact: false, oneLine: true },
} as const satisfies Record<string, RecordPillSlots>;

type RecordPillHostKind = keyof typeof HOSTS;

const RecordPillHostContext = createContext<RecordPillHostKind>("default");

/** Declares what the pills inside this surface draw. */
export function RecordPillHost({
  host,
  children,
}: {
  host: RecordPillHostKind;
  children: ReactNode;
}) {
  return (
    <RecordPillHostContext.Provider value={host}>
      {children}
    </RecordPillHostContext.Provider>
  );
}

/** A dense table cell has its own columns for facts, whatever its host says. */
export function useRecordPillSlots(): RecordPillSlots {
  const host = HOSTS[useContext(RecordPillHostContext)];
  const dense = useDenseCell();
  return dense ? { ...host, fact: false } : host;
}

export type RecordPillFact = {
  text: string;
  /** Money that left the ledger's usual direction: a refund or a credit. */
  negative?: boolean;
};

/**
 * Noninteractive identity shared by record links and selectable record rows.
 * Slots draw in one order: mark, type, title, qualifier, fact. The title leads
 * in ink; the qualifier follows muted and truncates first; the fact never
 * truncates. Owners name the full identity accessibly; this pill only orders
 * what is drawn.
 */
export function RecordPill({
  name,
  mark,
  type,
  qualifier,
  fact,
  state,
  replaced,
  badge,
  title,
  oneLine,
}: {
  name: string;
  mark: ReactNode;
  /** The host's rows align in columns, so the title truncates. */
  oneLine?: boolean;
  /** The record type's shortcode prefix ("EXP"). */
  type?: string | null;
  /** A hierarchy path or the shared part of a title. */
  qualifier?: string | null;
  fact?: RecordPillFact | null;
  /**
   * `deleted`: the record is gone. `current`: the page already shows it.
   * `selected`: a selectable pill's chosen option (its owner is the button).
   */
  state?: "deleted" | "current" | "selected";
  /** The code this reference named before its record merged into this one. */
  replaced?: string | null;
  /** A short trailing tag after the fact ("default"). */
  badge?: string | null;
  /** Full accessible/hover title when hierarchy ancestors are elided or truncated. */
  title?: string;
}) {
  // Dense table cells and explicit `oneLine` hosts keep one line and truncate
  // the title. Default and mixed hosts wrap long names and qualifiers while
  // keeping any trailing fact atomic.
  const dense = useDenseCell() || Boolean(oneLine);
  return (
    <span
      data-entity-pill=""
      data-state={state}
      title={title}
      className={cn(
        // Entity pill: recessed tonal fill on chip radius without noisy outer
        // chrome, led by the record's domain mark. Keep the mark inline beside
        // the title so short labels never drop onto a second line under it.
        "inline-flex min-h-(--record-pill-height) max-w-full min-w-0 items-center gap-1 rounded-chip border border-transparent bg-fill-2 py-px ps-0.5 pe-1.5 align-middle text-xs leading-none font-normal text-foreground transition-colors duration-(--brand-motion-fast)",
        dense ? "overflow-hidden" : "py-0.5",
        state === "deleted" &&
          "border-dashed border-border bg-transparent text-muted-foreground",
        state === "current" && "bg-fill-3 font-medium",
        state === "selected" &&
          "border-primary/40 bg-action-create-surface font-medium text-primary",
        // Only a pill inside a link or button answers hover; a static pill
        // must not promise a click it cannot take.
        state !== "current" &&
          state !== "selected" &&
          "in-[a,button]:hover:bg-fill-3",
      )}
    >
      <span className="flex size-(--record-pill-mark) shrink-0 items-center justify-center">
        {mark}
      </span>
      {type ? (
        // Visual only: a link's accessible name stays the record's own name.
        <span aria-hidden className="shrink-0 font-mono text-muted-foreground">
          {type}
        </span>
      ) : null}
      {replaced ? (
        <span className="shrink-0 text-muted-foreground">
          <span className="font-mono line-through">{replaced}</span>{" "}
          <span aria-hidden>→</span>
        </span>
      ) : null}
      {qualifier ? (
        <span
          className={cn(
            "min-w-0",
            dense
              ? "flex items-baseline gap-1"
              : "leading-4 wrap-anywhere whitespace-normal",
          )}
        >
          <span
            data-record-pill-name=""
            className={cn(
              "font-medium",
              state === "deleted" && "line-through",
              // The title gives way only once the qualifier has none left.
              dense && "min-w-0 truncate",
            )}
          >
            {name}
          </span>{" "}
          <span
            className={cn(
              "text-xs text-muted-foreground",
              dense && "min-w-0 shrink-[1000] truncate",
            )}
          >
            {qualifier}
          </span>
        </span>
      ) : (
        <span
          data-record-pill-name=""
          className={cn(
            "min-w-0",
            state === "deleted" && "line-through",
            dense ? "truncate" : "leading-4 wrap-anywhere whitespace-normal",
          )}
        >
          {name}
        </span>
      )}
      {fact ? (
        <span
          className={cn(
            "shrink-0 border-s border-border ps-1.5 font-mono text-foreground-secondary tabular-nums",
            dense && "self-stretch",
            "flex items-center whitespace-nowrap",
            fact.negative && "text-destructive",
          )}
        >
          {fact.text}
        </span>
      ) : null}
      {badge ? (
        <span className="shrink-0 rounded-inner-chip bg-action-create-surface px-1 py-px font-mono text-2xs font-normal text-primary">
          {badge}
        </span>
      ) : null}
    </span>
  );
}
