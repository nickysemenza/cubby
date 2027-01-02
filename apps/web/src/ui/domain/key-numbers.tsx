import type { CrossPlatformIconName } from "@cubby/schemas/values/icons";
import { cn } from "cn";
import { type CSSProperties, type ReactNode, useId } from "react";

import { AttributeIcon } from "~/ui/domain/attribute-icon";
import type { Icon } from "~/ui/icon";
import { ChangedValue, type ValueChange } from "~/ui/machinery/value-change";
import { Skeleton } from "~/ui/primitives/skeleton";

import { TONE_TEXT } from "./facts";
import type { RecordTone } from "./record-list";
import { StageGlyph } from "./state-badge";

/** One key number: spend, on hand, a count. */
export interface KeyNumber {
  /** Stable key; defaults to `label`. */
  id?: string;
  label: string;
  /**
   * The figure's muted attribute icon beside its label: a cross-platform icon
   * name (drawn by `AttributeIcon`) or a glyph component. Never toned.
   */
  icon?: Icon | CrossPlatformIconName;
  value: ReactNode;
  /** Semantic value and scope for change feedback. */
  change?: ValueChange;
  /** Column only: what the number counts, when wider than its label says. */
  qualifier?: string;
  /** Strip and column: a quiet line under the number ("8 days ago"). */
  context?: ReactNode;
  /** Strip and column: a small trend with the number (a twelve-bar spark). */
  spark?: ReactNode;
  /** Money reads in mono inline (CurrencyValue's `.money` does the same). */
  money?: boolean;
  /** A real condition on the number (a warning, a credit); never decoration. */
  tone?: RecordTone;
  /** Drill-through: the number becomes a button that filters its owner. */
  onSelect?: () => void;
  /** Strip only: `value` is its own control, stretched over the cell. */
  interactive?: boolean;
  /** The drill-through this number currently applies. */
  active?: boolean;
  /** Tallies only: the count asks for a member (needs review), marked in signal. */
  attention?: boolean;
}

type KeyNumbersProps = {
  items: readonly KeyNumber[];
  /**
   * `strip`: joined cells between hairlines — detail headers, inspectors
   * (two-up when narrow) and dashboards. `inline`: one sentence of figures
   * ("$2,481.20 this year · 38 purchases") for list headers and dense places.
   * `tallies`: value-first running counts beneath a step or stage, between
   * soft hairlines. `column`: one figure per row, label at the start and
   * number at the end, for the top of a side column.
   */
  layout: "strip" | "inline" | "tallies" | "column";
  /** Accessible name of the region ("Key numbers", "Spend summary"). */
  label: string;
  /** Strip only: a trailing chart cell (the detail monthly spend). */
  chart?: ReactNode;
  /** Strip only: render placeholder cells instead of items while loading. */
  loading?: boolean;
  /** Strip only: placeholder cells while the figures load. */
  loadingCount?: number;
  /**
   * Strip only: a record's glance at the record's 15px figure size. Every
   * cell on one row from 52rem of the strip's own width, three to a row from
   * 26rem, else two: a narrower cell breaks money mid-figure.
   */
  glance?: boolean;
  className?: string;
  "data-testid"?: string;
};

function resolveStripPlaceholders(
  loading: boolean | undefined,
  loadingCount: number | undefined,
  itemCount: number,
): number {
  if (loading === true) return loadingCount ?? Math.max(itemCount, 1);
  if (loading === false) return 0;
  return itemCount === 0 ? (loadingCount ?? 0) : 0;
}

/**
 * The one key-number component: a `section` named by `label`. The strip is a
 * `dl` (label above figure); inline and tallies read value-first, so they are
 * lists whose DOM order is the visual order ("$2,481 this year").
 */
export function KeyNumbers({
  items,
  layout,
  label,
  chart,
  loading,
  loadingCount,
  glance = false,
  className,
  "data-testid": testId,
}: KeyNumbersProps) {
  if (layout === "inline") {
    if (items.length === 0) return null;
    return (
      <section
        aria-label={label}
        className={cn("min-w-0 overflow-x-clip", className)}
        data-testid={testId}
      >
        {/* Each dot sits in its figure's start margin; the negative margin
            clips the one that would open a wrapped line. */}
        <ul className="-ms-3 flex min-w-0 flex-wrap items-baseline text-sm/4.5 text-muted-foreground">
          {items.map((item, index) => (
            <InlineNumber
              key={item.id ?? item.label}
              item={item}
              separated={index > 0}
            />
          ))}
        </ul>
      </section>
    );
  }
  if (layout === "tallies") {
    if (items.length === 0) return null;
    return (
      <section
        aria-label={label}
        className={cn(
          "min-w-0 overflow-hidden border-y border-border",
          className,
        )}
        data-testid={testId}
      >
        {/* Every tally draws its start hairline; -1px hides the one that
            starts each wrapped line. */}
        <ul className="-ms-px flex min-w-0 flex-wrap">
          {items.map((item) => (
            <TallyNumber key={item.id ?? item.label} item={item} />
          ))}
        </ul>
      </section>
    );
  }
  if (layout === "column") {
    if (items.length === 0) return null;
    return (
      <section
        aria-label={label}
        className={cn("min-w-0", className)}
        data-testid={testId}
      >
        <dl className="grid min-w-0 gap-3">
          {items.map((item) => (
            <ColumnNumber key={item.id ?? item.label} item={item} />
          ))}
        </dl>
      </section>
    );
  }
  const placeholders = resolveStripPlaceholders(
    loading,
    loadingCount,
    items.length,
  );
  const visibleItems = placeholders > 0 ? [] : items;
  if (visibleItems.length === 0 && placeholders === 0 && chart == null)
    return null;
  // SAFETY: React CSSProperties has no index signature for custom
  // properties; the glance grid class reads this one as its track list.
  const glanceColumns = {
    "--glance-columns": `repeat(${Math.max(visibleItems.length, placeholders, 1)}, minmax(0, 1fr))`,
  } as CSSProperties;
  const hasMoney = visibleItems.some((item) => item.money);
  return (
    <section
      aria-label={label}
      aria-busy={placeholders > 0 || undefined}
      className={cn(
        "@container/numbers min-w-0 overflow-hidden",
        !glance && "border-y border-border",
        className,
      )}
      data-testid={testId}
    >
      {/* Cells draw their start and top hairlines; the -1px offset hides the
          outer ones so wrapped rows stay ruled at any width. */}
      <dl
        className={cn(
          "-ms-px -mt-px grid",
          glance
            ? "grid-cols-2 @min-[26rem]/numbers:grid-cols-3 @min-[52rem]/numbers:grid-cols-(--glance-columns)"
            : hasMoney
              ? "grid-cols-[repeat(auto-fit,minmax(min(100%,10.5rem),1fr))]"
              : "grid-cols-[repeat(auto-fit,minmax(min(100%,8.5rem),1fr))]",
        )}
        style={glance ? glanceColumns : undefined}
      >
        {visibleItems.map((item) => (
          <StripNumber
            key={item.id ?? item.label}
            item={item}
            glance={glance}
            hasMoney={hasMoney}
          />
        ))}
        {Array.from({ length: placeholders }, (_, index) => (
          <div key={index} className={CELL_CLASS}>
            <Skeleton className="h-4.5 w-20" />
            <Skeleton className="mt-1 h-6 w-24" />
          </div>
        ))}
        {chart != null && (
          // Two tracks only once two fit; a one-column strip keeps one.
          <div
            className={cn(
              CELL_CLASS,
              "min-w-0 @min-[21rem]/numbers:col-span-2",
            )}
          >
            {chart}
          </div>
        )}
      </dl>
    </section>
  );
}

/**
 * What sits beside a figure that jumps: its links and popovers stay above the
 * jump, which covers the whole figure, and a click between them still jumps.
 */
const ABOVE_JUMP =
  "pointer-events-none relative z-10 [&_:is(a,button,[role=button])]:pointer-events-auto";

const CELL_CLASS = "min-w-0 border-t border-s border-border px-3 py-2.5";
const GLANCE_CELL_CLASS =
  "min-w-0 border-t border-s border-border px-2.5 py-1.5";

/** One-line labels keep values aligned across a row; values and context wrap
 * so no figure or qualifier is hidden. */
function StripNumber({
  item,
  glance,
  hasMoney,
}: {
  item: KeyNumber;
  glance: boolean;
  hasMoney: boolean;
}) {
  const labelId = useId();
  return (
    <div
      className={cn(
        "@container/cell",
        glance ? GLANCE_CELL_CLASS : CELL_CLASS,
        (item.onSelect || item.interactive) && "relative hover:bg-well",
        item.onSelect && "group/number cursor-pointer",
      )}
    >
      <dt
        id={labelId}
        title={item.label}
        className={cn(
          "flex items-center gap-1 text-xs/4.5 text-muted-foreground",
          // A drill-through label carries a quiet dotted rule at rest.
          item.onSelect &&
            "underline decoration-muted-foreground/40 decoration-dotted underline-offset-2 group-hover/number:text-foreground",
        )}
      >
        <LeadingIcon icon={item.icon} />
        <span className="truncate">{item.label}</span>
      </dt>
      <dd
        className={cn(
          // Sunroom hero figures: SF Mono tabular numerals at regular weight;
          // size, not boldness, carries the hierarchy. Fluid cqi sizing keeps
          // 6-7 figure currency amounts on one line inside dense strips.
          "min-w-0 font-mono font-normal tracking-[-0.02em] text-foreground-strong tabular-nums [&_*]:text-inherit",
          item.money ? "whitespace-nowrap" : "wrap-anywhere",
          glance
            ? item.money || hasMoney
              ? "text-[clamp(0.9375rem,9.5cqi,1.125rem)]/6"
              : "text-base/5.5"
            : item.money || hasMoney
              ? "text-[clamp(1rem,9.5cqi,1.375rem)]/7"
              : "text-[clamp(1.125rem,10.5cqi,1.75rem)]/9",
          item.tone && TONE_TEXT[item.tone],
          item.active && "text-link",
        )}
      >
        {item.spark != null ? (
          <span className="flex min-w-0 flex-wrap items-end gap-x-2">
            <span className="min-w-0">
              <Value item={item} labelId={labelId} />
            </span>
            <span className={cn("mb-1 min-w-0", item.onSelect && ABOVE_JUMP)}>
              {item.spark}
            </span>
          </span>
        ) : (
          <Value item={item} labelId={labelId} />
        )}
      </dd>
      {item.context != null && (
        <dd
          className={cn(
            "min-w-0 text-xs/4.5 wrap-anywhere text-muted-foreground",
            item.onSelect && ABOVE_JUMP,
          )}
        >
          {item.context}
        </dd>
      )}
    </div>
  );
}

/** The number shares the label's line; its scope and trend share the next. */
function ColumnNumber({ item }: { item: KeyNumber }) {
  const labelId = useId();
  return (
    <div
      data-key-number={item.id ?? item.label}
      className={cn(
        "grid min-w-0 grid-cols-[minmax(min-content,1fr)_minmax(0,auto)] items-baseline gap-x-3",
        item.onSelect && "group/number relative cursor-pointer",
      )}
    >
      <dt id={labelId} className="min-w-0 text-sm/5 text-muted-foreground">
        <span
          className={cn(
            item.onSelect &&
              "underline decoration-muted-foreground/40 decoration-dotted underline-offset-2 group-hover/number:text-foreground",
          )}
        >
          {item.label}
        </span>
        {item.qualifier ? (
          <span className="block text-xs/4.5">{item.qualifier}</span>
        ) : null}
      </dt>
      <dd
        className={cn(
          "min-w-0 text-end font-mono text-lg/6 font-normal tracking-[-0.02em] text-balance wrap-break-word text-foreground-strong tabular-nums",
          item.tone && TONE_TEXT[item.tone],
        )}
      >
        <Value item={item} labelId={labelId} />
      </dd>
      {item.spark != null || item.context != null ? (
        <dd
          className={cn(
            "col-span-2 mt-1 flex min-w-0 items-end gap-3 text-xs/4.5 text-muted-foreground",
            item.spark != null ? "justify-between" : "justify-end",
            item.onSelect && ABOVE_JUMP,
          )}
        >
          {item.spark != null ? (
            <span className="min-w-0 shrink-0">{item.spark}</span>
          ) : null}
          {item.context != null ? (
            <span className="max-w-full min-w-0 text-end wrap-anywhere">
              {item.context}
            </span>
          ) : null}
        </dd>
      ) : null}
    </div>
  );
}

function TallyNumber({ item }: { item: KeyNumber }) {
  const labelId = useId();
  return (
    <li
      className={cn(
        "relative flex min-w-24 flex-col border-s border-border/60 py-1.5 ps-4 pe-4 max-md:min-w-20",
        item.onSelect &&
          "hover:[&_[data-tally-label]]:text-foreground hover:[&_[data-tally-label]]:underline",
      )}
    >
      <span
        className={cn(
          "flex items-center gap-1.5 font-mono text-sm/5.5 font-normal text-foreground-strong tabular-nums",
          item.tone && TONE_TEXT[item.tone],
          item.active && "text-link",
        )}
      >
        {item.attention ? (
          // The Needs you square, named, not a bare signal-colour bar.
          <>
            <StageGlyph stage="needs_you" />
            <span className="sr-only">Needs attention:</span>
          </>
        ) : null}
        <Value item={item} labelId={labelId} />
      </span>
      <span
        data-tally-label=""
        className="flex min-w-0 items-center gap-1 text-xs/4 text-muted-foreground"
      >
        <LeadingIcon icon={item.icon} />
        <span id={labelId}>{item.label}</span>
      </span>
    </li>
  );
}

function InlineNumber({
  item,
  separated,
}: {
  item: KeyNumber;
  separated: boolean;
}) {
  const labelId = useId();
  return (
    <li
      className={cn(
        "relative inline-flex items-baseline gap-1 ps-3",
        item.onSelect && "hover:text-foreground",
      )}
    >
      {separated ? (
        <span aria-hidden className="absolute start-1">
          ·
        </span>
      ) : null}
      {item.icon && item.icon !== "money" ? (
        // Value-first figures lead with the icon, centred on the line while
        // the value and label keep sharing a baseline. Money already leads with $.
        <span className="flex self-center">
          <LeadingIcon icon={item.icon} />
        </span>
      ) : null}
      <span
        className={cn(
          "font-mono font-normal text-foreground tabular-nums [&_.money]:font-mono",
          item.tone && TONE_TEXT[item.tone],
          item.active && "text-link",
        )}
      >
        <Value item={item} labelId={labelId} />
      </span>
      <span id={labelId}>{item.label}</span>
    </li>
  );
}

/** A figure's muted leading glyph; a value tone never reaches it. */
function LeadingIcon({ icon }: { icon: KeyNumber["icon"] }) {
  if (icon == null) return null;
  if (typeof icon === "string") return <AttributeIcon name={icon} />;
  const Glyph = icon;
  return (
    <Glyph className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
  );
}

/**
 * A drill-through value stays inside its `dd` (a button may not wrap the
 * description terms); its hit area stretches over the whole figure and it is
 * named by both the label and the value.
 */
function Value({ item, labelId }: { item: KeyNumber; labelId: string }) {
  const valueId = useId();
  const value = <ChangedValue change={item.change}>{item.value}</ChangedValue>;
  if (!item.onSelect) return value;
  // The cell's button covers it as a sibling: a value may hold its own
  // control (a date's tooltip), which a button cannot contain.
  return (
    <>
      <span id={valueId} className="min-w-0">
        {value}
      </span>
      <button
        type="button"
        onClick={item.onSelect}
        aria-pressed={item.active}
        aria-labelledby={`${labelId} ${valueId}`}
        className="absolute inset-0 rounded-chip outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset [@media(pointer:coarse)]:after:absolute [@media(pointer:coarse)]:after:top-1/2 [@media(pointer:coarse)]:after:left-1/2 [@media(pointer:coarse)]:after:h-[max(100%,2.75rem)] [@media(pointer:coarse)]:after:w-[max(100%,2.75rem)] [@media(pointer:coarse)]:after:-translate-x-1/2 [@media(pointer:coarse)]:after:-translate-y-1/2"
      />
    </>
  );
}
