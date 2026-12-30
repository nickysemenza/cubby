import type { CrossPlatformIconName } from "@cubby/schemas/values/icons";
import { cn } from "cn";
import type { ReactNode } from "react";

import { formatCount } from "~/lib/number-format";
import { AttributeIcon } from "~/ui/domain/attribute-icon";
import { ChevronRightIcon } from "~/ui/icons/chevron-right.gen";
import { FilterIcon } from "~/ui/icons/filter.gen";
import { HideIcon } from "~/ui/icons/hide.gen";
import { InfoIcon } from "~/ui/icons/info.gen";
import { LazyPopover } from "~/ui/primitives/popover";

/** A phase section's square mark: Needs you, Active, Recently finished. */
export function SectionPhaseMark({
  phase,
}: {
  phase: "needs" | "active" | "finished";
}) {
  return (
    <span
      aria-hidden
      data-phase-mark={phase}
      className={cn(
        "grid size-2.25 shrink-0 place-items-center rounded-[2px]",
        // Citron alone has no edge on a light sheet; an ink ring holds it.
        phase === "needs" &&
          "bg-needs ring-1 ring-needs-foreground/45 ring-inset",
        phase === "active" && "bg-running",
        phase === "finished" && "bg-positive",
      )}
    >
      {phase === "needs" ? (
        <span className="size-0.75 rounded-[1px] bg-needs-foreground" />
      ) : null}
    </span>
  );
}

/** A section total drawn under its own column. */
export interface SectionColumnTotal {
  label: string;
  columnId: string;
  /** Inset from the table's start edge; a CSS length over the column widths. */
  start: string;
  width: string;
  numeric: boolean;
  node: ReactNode;
}

interface SectionHeaderProps {
  /** Fixed virtual table band, including its divider. Shelves can wrap. */
  bandHeight?: number;
  title: string;
  /** The grouping field's muted attribute icon, leading the label. */
  icon?: CrossPlatformIconName;
  /** Noninteractive identity presentation; title remains the accessible name. */
  labelContent?: ReactNode;
  count: number;
  depth?: number;
  collapsed?: boolean;
  onToggle?: () => void;
  /** "Filter to this": present only when the grouped field has a declared filter. */
  onFilter?: () => void;
  /** Excludes matching records while keeping the grouping. */
  onExclude?: () => void;
  excludeReason?: string;
  /** Beside the label and count: a record link the plain label cannot carry. */
  aside?: ReactNode;
  /** The section's own commands, always visible at the trailing edge. */
  actions?: ReactNode;
  /** Totals aligned under their columns; the band spans the table's full width. */
  columnTotals?: readonly SectionColumnTotal[];
  /** Totals with no column here: printed beside the label, each named. */
  labelledTotals?: readonly {
    columnId: string;
    label: string;
    node: ReactNode;
  }[];
  className?: string;
}

const ACTION_CLASS =
  "inline-flex min-h-11 min-w-11 items-center justify-center gap-1 rounded-sm px-1.5 py-0.5 text-xs text-muted-foreground opacity-0 transition-opacity group-hover/section:opacity-100 hover:bg-background hover:text-foreground focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none pointer-coarse:opacity-100 md:min-h-0 md:min-w-0";

/**
 * Header of one grouped-list section: a neutral band with the section's
 * label and its count over the whole filtered set. "Filter to this" and
 * "Exclude matching records" reveal on hover and stay reachable by keyboard.
 */
export function SectionHeader({
  bandHeight,
  title,
  icon,
  labelContent,
  count,
  depth = 0,
  collapsed = false,
  onToggle,
  onFilter,
  onExclude,
  excludeReason,
  aside,
  actions,
  columnTotals,
  labelledTotals,
  className,
}: SectionHeaderProps) {
  const fixed = bandHeight !== undefined;
  const actionClass = fixed ? cn(ACTION_CLASS, "h-full min-h-0") : ACTION_CLASS;
  return (
    <div
      data-slot="list-section-header"
      style={fixed ? { height: bandHeight } : undefined}
      className={cn(
        "group/section relative flex min-h-11 items-center gap-2 border-b border-hairline-soft bg-card px-2 md:h-(--table-row-height) md:min-h-(--table-row-height) md:bg-(--table-section-surface)",
        fixed &&
          "min-h-0 border-b-0 shadow-[inset_0_-1px_var(--hairline-soft)] md:min-h-0",
        className,
      )}
    >
      <div
        // The label stays readable on a horizontally scrolled table: the band
        // spans every column, and the sticky run parks at the pane's edge.
        className={cn(
          "sticky left-2 z-10 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 bg-card py-1 md:flex-nowrap md:bg-(--table-section-surface) md:py-0",
          fixed && "h-full flex-nowrap py-0",
        )}
        style={{ paddingInlineStart: `${depth * 12}px` }}
      >
        <h3
          aria-label={title}
          className={cn(
            "min-w-0 truncate text-sm font-semibold",
            fixed && onToggle && "h-full",
          )}
        >
          {onToggle ? (
            <button
              type="button"
              onClick={onToggle}
              aria-expanded={!collapsed}
              aria-label={`${collapsed ? "Expand" : "Collapse"} ${title}`}
              className={cn(
                "inline-flex min-h-11 max-w-full items-center gap-1 rounded-sm text-left outline-none focus-visible:ring-2 focus-visible:ring-ring md:min-h-(--table-row-height)",
                fixed && "h-full min-h-0 md:min-h-0",
              )}
            >
              <ChevronRightIcon
                aria-hidden
                className={cn(
                  "size-3 shrink-0 text-muted-foreground transition-transform duration-(--brand-motion-fast) ease-cozy",
                  !collapsed && "rotate-90",
                )}
              />
              {icon ? <AttributeIcon name={icon} /> : null}
              <span className="truncate">{labelContent ?? title}</span>
            </button>
          ) : icon ? (
            <span className="inline-flex max-w-full items-center gap-1">
              <AttributeIcon name={icon} />
              <span className="truncate">{labelContent ?? title}</span>
            </span>
          ) : (
            (labelContent ?? title)
          )}
        </h3>
        <span className="text-xs text-muted-foreground tabular-nums">
          {formatCount(count)}
        </span>
        {aside ? (
          <div className="flex min-w-0 items-center gap-2 text-xs">{aside}</div>
        ) : null}
        {labelledTotals?.map((total) => (
          <span
            key={total.columnId}
            className="inline-flex shrink-0 items-center gap-1 text-xs"
          >
            <span className="text-muted-foreground">{total.label}</span>
            {total.node}
          </span>
        ))}
      </div>
      {onFilter || onExclude || excludeReason || actions ? (
        <div
          className={cn(
            "sticky right-2 z-10 ml-auto flex items-center gap-0.5 bg-card md:bg-(--table-section-surface)",
            fixed && "h-full",
          )}
        >
          {onFilter ? (
            <button type="button" onClick={onFilter} className={actionClass}>
              <FilterIcon aria-hidden className="size-3.5" />
              <span className="max-sm:sr-only">Filter to this</span>
              <span className="sr-only">: {title}</span>
            </button>
          ) : null}
          {onExclude ? (
            <button
              type="button"
              onClick={onExclude}
              className={actionClass}
              title="Removes matching records from every group. Collapse this section to keep the records and totals unchanged."
            >
              <HideIcon aria-hidden className="size-3.5" />
              <span className="max-sm:sr-only">Exclude matching records</span>
              <span className="sr-only">: {title}</span>
            </button>
          ) : null}
          {!onExclude && excludeReason ? (
            <LazyPopover
              align="end"
              trigger={
                <button
                  type="button"
                  className={actionClass}
                  aria-label={`Why exclusion is unavailable: ${title}`}
                  title="Why exclusion is unavailable"
                >
                  <InfoIcon aria-hidden className="size-3.5" />
                </button>
              }
              content={() => <p>{excludeReason}</p>}
            />
          ) : null}
          {actions}
        </div>
      ) : null}
      {columnTotals?.map((total) => (
        <span
          key={total.columnId}
          data-section-total={total.columnId}
          className={cn(
            // Beneath the sticky label and actions (z-10, opaque), so a total
            // under a scrolled column never paints over the section's name.
            "absolute inset-y-0 z-0 flex items-center px-1 text-xs tabular-nums focus-within:z-20 focus-within:bg-card",
            total.numeric && "justify-end",
          )}
          style={{ insetInlineStart: total.start, width: total.width }}
        >
          <LazyPopover
            align={total.numeric ? "end" : "start"}
            stopPropagation
            trigger={
              <button
                type="button"
                className="max-w-full truncate rounded-sm underline decoration-dotted underline-offset-4 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset [&_[data-metric-average]]:hidden"
              >
                <span className="sr-only">
                  {total.label} for {title}:{" "}
                </span>
                {total.node}
              </button>
            }
            content={() => (
              <div className="space-y-1 text-sm tabular-nums">
                <p className="font-medium">
                  {total.label} · {title}
                </p>
                {total.node}
              </div>
            )}
          />
        </span>
      ))}
    </div>
  );
}
