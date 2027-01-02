import { cn } from "cn";
import {
  createContext,
  type PointerEvent,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";

import type { RecordPillFact } from "~/entity/components/record-pill-identity";
import { useDenseCell } from "~/ui/data-ink/stacked-value";
import { Tooltip, TooltipContent } from "~/ui/primitives/tooltip";

export type { RecordPillFact };

type RecordPillWrap = "truncate" | "words";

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
  /** Opt-in word wrapping for full-width detail values. */
  wrap: RecordPillWrap;
};

type HostSlotVisibility = Pick<RecordPillSlots, "type" | "qualifier" | "fact">;

const HOSTS = {
  /** Detail values and anything undeclared: what the reference already carries. */
  default: { type: false, qualifier: true, fact: true },
  /** A sentence or note: the pill must not outweigh the words around it. */
  prose: { type: false, qualifier: false, fact: false },
  /** Lists that mix record types. */
  mixed: { type: true, qualifier: true, fact: true },
  /**
   * Activity rows: the aligned shortcode column names the type and the mark
   * carries the qualifier, so the pill adds only the fact.
   */
  feed: { type: false, qualifier: false, fact: true },
  /** Rows whose columns or header already state the type and the facts. */
  columns: { type: false, qualifier: false, fact: false },
  strip: { type: false, qualifier: false, fact: false },
} as const satisfies Record<string, HostSlotVisibility>;

type RecordPillHostKind = keyof typeof HOSTS;

type RecordPillHostValue = {
  host: RecordPillHostKind;
  wrap: RecordPillWrap;
};

const RecordPillHostContext = createContext<RecordPillHostValue>({
  host: "default",
  wrap: "truncate",
});

/** Declares what the pills inside this surface draw. */
export function RecordPillHost({
  host,
  wrap = "truncate",
  children,
}: {
  host: RecordPillHostKind;
  /** Opt in to word wrapping where a pill has a full-width value to itself. */
  wrap?: RecordPillWrap;
  children: ReactNode;
}) {
  const value = useMemo(() => ({ host, wrap }), [host, wrap]);
  return (
    <RecordPillHostContext.Provider value={value}>
      {children}
    </RecordPillHostContext.Provider>
  );
}

/** A dense table cell has its own columns for facts, whatever its host says. */
export function useRecordPillSlots(): RecordPillSlots {
  const { host, wrap } = useContext(RecordPillHostContext);
  const base = HOSTS[host];
  const dense = useDenseCell();
  if (dense) return { ...base, fact: false, oneLine: true, wrap: "truncate" };
  return { ...base, oneLine: wrap !== "words", wrap };
}

function resolvePillTitle(
  tooltipAnchor: HTMLElement | null,
  singleLine: boolean,
  fullTitle: string,
  title: string | undefined,
): string | undefined {
  if (tooltipAnchor) return undefined;
  return singleLine ? fullTitle : title;
}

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
  wrap,
  markOnly = false,
}: {
  name: string;
  mark: ReactNode;
  /** Force one-line truncation even inside a wrapping host. */
  oneLine?: boolean;
  /** Opt in to wrapping on words where a pill has a full-width value to itself. */
  wrap?: RecordPillWrap;
  /** Draw the mark alone; the name stays spoken and in the tooltip. */
  markOnly?: boolean;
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
  const slots = useRecordPillSlots();
  const effectiveWrap = wrap ?? slots.wrap;
  // Record pills stay one line and truncate by default. Only an explicit
  // `wrap="words"` outside dense table cells and `oneLine` wraps across lines.
  const singleLine =
    useDenseCell() || Boolean(oneLine) || effectiveWrap !== "words";
  const fullTitle = title ?? (qualifier ? `${name} · ${qualifier}` : name);
  const pillRef = useRef<HTMLSpanElement>(null);
  const nameRef = useRef<HTMLSpanElement>(null);
  const qualifierRef = useRef<HTMLSpanElement>(null);
  const tooltipId = useId();
  const [tooltipAnchor, setTooltipAnchor] = useState<HTMLElement | null>(null);

  const shouldRevealFullTitle = useCallback(() => {
    if (!singleLine) return false;
    if (title || markOnly) return true;
    const nameEl = nameRef.current;
    if (nameEl && nameEl.scrollWidth > nameEl.clientWidth + 1) return true;
    const qualifierEl = qualifierRef.current;
    return Boolean(
      qualifierEl &&
      (qualifierEl.scrollWidth > qualifierEl.clientWidth + 1 ||
        // Wrapped out of the pill's one line.
        (nameEl &&
          qualifierEl.offsetTop >= nameEl.offsetTop + nameEl.offsetHeight)),
    );
  }, [singleLine, title, markOnly]);

  useEffect(() => {
    if (!singleLine) {
      setTooltipAnchor(null);
      return;
    }
    const pill = pillRef.current;
    const owner = pill?.closest<HTMLElement>("a, button");
    if (!pill || !owner || owner.hasAttribute("data-record-preview-link"))
      return;
    const onFocus = () => {
      if (!owner.matches(":focus-visible")) return;
      if (shouldRevealFullTitle()) setTooltipAnchor(pill);
    };
    const onBlur = () => setTooltipAnchor(null);
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setTooltipAnchor(null);
    };
    owner.addEventListener("focus", onFocus);
    owner.addEventListener("blur", onBlur);
    owner.addEventListener("keydown", onKeyDown);
    return () => {
      owner.removeEventListener("focus", onFocus);
      owner.removeEventListener("blur", onBlur);
      owner.removeEventListener("keydown", onKeyDown);
    };
  }, [singleLine, shouldRevealFullTitle]);

  const handlePointerEnter = (event: PointerEvent<HTMLSpanElement>) => {
    if (!singleLine || event.pointerType === "touch") return;
    const pill = event.currentTarget;
    if (pill.closest("[data-table-scrolling], [data-record-preview-link]"))
      return;
    if (shouldRevealFullTitle()) setTooltipAnchor(pill);
  };

  const handlePointerLeave = (event: PointerEvent<HTMLSpanElement>) => {
    const owner = event.currentTarget.closest("a, button");
    if (owner?.matches(":focus-visible")) return;
    setTooltipAnchor(null);
  };

  return (
    <>
      <span
        ref={pillRef}
        data-entity-pill=""
        data-tight-form={markOnly ? "" : undefined}
        data-state={state}
        data-wrap={singleLine ? "truncate" : "words"}
        title={resolvePillTitle(tooltipAnchor, singleLine, fullTitle, title)}
        aria-describedby={tooltipAnchor ? tooltipId : undefined}
        onPointerEnter={handlePointerEnter}
        onPointerLeave={handlePointerLeave}
        className={cn(
          // Entity pill: neutral grey pill fill with green link text when
          // interactive, led by the record's domain mark. Green fill stays
          // reserved for good status. Keep the mark inline beside the title so
          // short labels never drop onto a second line under it.
          "inline-flex min-h-(--record-pill-height) max-w-full min-w-0 items-center gap-1 rounded-chip border border-transparent bg-fill-2 py-px ps-0.5 pe-1.5 align-middle text-xs leading-4 font-normal text-foreground transition-colors duration-(--brand-motion-fast)",
          singleLine ? "overflow-hidden" : "py-0.5",
          markOnly && "pe-0.5",
          state === "deleted" &&
            "border-dashed border-border bg-transparent text-muted-foreground",
          state === "current" && "bg-fill-3 font-medium text-foreground",
          state === "selected" &&
            "border-ink-edge-strong bg-fill-3 font-medium text-link",
          // Only a pill inside a link or button answers hover or takes green
          // link ink; a static pill must not promise a click it cannot take.
          state !== "current" &&
            state !== "deleted" &&
            "in-[a,button]:text-link",
          state !== "current" &&
            state !== "selected" &&
            "in-[a,button]:hover:bg-fill-3",
        )}
      >
        <span className="flex size-(--record-pill-mark) shrink-0 items-center justify-center">
          {mark}
        </span>
        {type && !markOnly ? (
          // Visual only: a link's accessible name stays the record's own name.
          <span
            aria-hidden
            className={cn(
              "font-mono text-muted-foreground",
              singleLine ? "min-w-0 overflow-hidden" : "shrink-0",
            )}
          >
            {type}
          </span>
        ) : null}
        {replaced ? (
          <span className="shrink-0 text-muted-foreground">
            <span className="font-mono line-through">{replaced}</span>{" "}
            <span aria-hidden>→</span>
          </span>
        ) : null}
        {qualifier && !markOnly ? (
          <span
            className={cn(
              "min-w-0",
              singleLine
                ? // One line tall, so a qualifier with no room left wraps out of
                  // sight instead of leaving a stray letter beside a cut name.
                  "flex h-4 min-w-[2ch] shrink-[1000] flex-wrap items-baseline gap-x-1 overflow-hidden"
                : "leading-4 break-words whitespace-normal",
            )}
          >
            <span
              ref={nameRef}
              data-record-pill-name=""
              className={cn(
                "font-medium",
                state === "deleted" && "line-through",
                singleLine && "max-w-full min-w-0 truncate",
              )}
            >
              {name}
            </span>{" "}
            <span
              ref={qualifierRef}
              className={cn(
                "text-xs text-muted-foreground",
                singleLine && "max-w-max min-w-0 flex-[1_1_4ch] truncate",
              )}
            >
              {qualifier}
            </span>
          </span>
        ) : (
          <span
            ref={nameRef}
            data-record-pill-name=""
            className={cn(
              "min-w-0",
              state === "deleted" && "line-through",
              markOnly && "sr-only",
              // The title gives way first, down to a few letters; the type and
              // badge follow, so a narrow pill never outgrows its box.
              !markOnly && singleLine
                ? "min-w-[2ch] shrink-[1000] truncate"
                : "leading-4 break-words whitespace-normal",
            )}
          >
            {name}
          </span>
        )}
        {fact && !markOnly ? (
          <span
            className={cn(
              "shrink-0 border-s border-border ps-1.5 font-mono text-foreground-secondary tabular-nums",
              singleLine && "self-stretch",
              "flex items-center whitespace-nowrap",
              fact.negative && "text-destructive",
            )}
          >
            {fact.text}
          </span>
        ) : null}
        {badge && !markOnly ? (
          <span
            className={cn(
              "rounded-inner-chip bg-fill-3 px-1 py-px font-mono text-2xs font-normal text-foreground-secondary",
              singleLine ? "min-w-0 truncate" : "shrink-0",
            )}
          >
            {badge}
          </span>
        ) : null}
      </span>
      {tooltipAnchor ? (
        <Tooltip
          lazy={false}
          open
          onOpenChange={(open) => {
            if (!open) setTooltipAnchor(null);
          }}
        >
          <TooltipContent anchor={tooltipAnchor} id={tooltipId} role="tooltip">
            {fullTitle}
          </TooltipContent>
        </Tooltip>
      ) : null}
    </>
  );
}
