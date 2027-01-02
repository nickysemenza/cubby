import { cn } from "cn";
import type { ReactNode } from "react";

import { ChevronRightIcon } from "~/ui/icons/chevron-right.gen";
import { CollapseAllIcon } from "~/ui/icons/collapse-all.gen";
import { ExpandAllIcon } from "~/ui/icons/expand-all.gen";
import { Button } from "~/ui/primitives/button";

interface TreeNodeCellProps {
  /** Zero-based nesting depth (`row.depth`). */
  depth: number;
  /** Whether this node has child rows that can be expanded. */
  canExpand: boolean;
  /** Current expanded state (`row.getIsExpanded()`). */
  isExpanded: boolean;
  /** Toggles expansion (`row.getToggleExpandedHandler()`). */
  onToggle: () => void;
  /** Optional node name for the expand/collapse button's accessible label. */
  label?: string;
  /** Optional count shown at the trailing edge (e.g. lazy server-tree children). */
  childCount?: number;
  /** Dim the node when excluded or already satisfied (e.g. "Already made"). */
  dimmed?: boolean;
  /** Reserve the disclosure lane on top-level leaves so sibling branches align. */
  alignTopLevelLeaves?: boolean;
  /** Compact prefix inside the node (e.g. kind tag or checkbox). */
  leading?: ReactNode;
  /** Inline controls or badges placed immediately after the node content. */
  trailing?: ReactNode;
  className?: string;
  children: ReactNode;
}

/**
 * Shared tree-column cell for hierarchical `RTable` views (Meals, Recipes,
 * Shopping, Product Kits, Locations, Categories). Draws continuous hairline
 * depth guides, a rotating disclosure chevron, and aligned leaf markers.
 */
export function TreeNodeCell({
  depth,
  canExpand,
  isExpanded,
  onToggle,
  label,
  childCount,
  dimmed = false,
  alignTopLevelLeaves = false,
  leading,
  trailing,
  className,
  children,
}: TreeNodeCellProps) {
  const safeDepth = Math.max(0, Math.min(depth, 8));
  const hasDisclosureSlot = canExpand || safeDepth > 0 || alignTopLevelLeaves;
  return (
    <div
      data-slot="tree-node-cell"
      data-tree-depth={safeDepth}
      className={cn(
        "flex min-w-0 items-center",
        dimmed && "opacity-55",
        className,
      )}
    >
      {safeDepth > 0 && (
        <span
          aria-hidden="true"
          className="flex shrink-0 items-stretch self-stretch"
        >
          {Array.from({ length: safeDepth }, (_, index) => (
            <span
              key={index}
              className="relative inline-block w-4 shrink-0 before:absolute before:-inset-y-3 before:left-3 before:w-px before:bg-hairline-soft before:content-['']"
            />
          ))}
        </span>
      )}
      {canExpand ? (
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          className="size-6 shrink-0"
          aria-expanded={isExpanded}
          aria-label={
            label
              ? isExpanded
                ? `Collapse ${label}`
                : `Expand ${label}`
              : isExpanded
                ? "Collapse"
                : "Expand"
          }
          onClick={(event) => {
            event.stopPropagation();
            onToggle();
          }}
        >
          <ChevronRightIcon
            aria-hidden="true"
            className={cn(
              "size-3.5 text-muted-foreground transition-transform duration-(--brand-motion-fast) ease-cozy",
              isExpanded && "rotate-90 text-foreground",
            )}
          />
        </Button>
      ) : safeDepth > 0 ? (
        <span
          aria-hidden="true"
          className="inline-flex size-6 shrink-0 items-center justify-center after:size-1 after:rounded-full after:bg-hairline-strong after:content-['']"
        />
      ) : alignTopLevelLeaves ? (
        <span aria-hidden="true" className="size-6 shrink-0" />
      ) : null}
      <div
        className={cn(
          "flex min-w-0 flex-1 items-center gap-1.5",
          hasDisclosureSlot && "ml-1.5",
        )}
      >
        {leading}
        <div data-cell-value="" className="min-w-0 flex-1 overflow-hidden">
          {children}
        </div>
        {trailing}
        {childCount != null && childCount > 0 ? (
          <span
            className="shrink-0 font-mono text-2xs text-muted-foreground tabular-nums"
            aria-label={`${childCount} nested`}
          >
            {childCount}
          </span>
        ) : null}
      </div>
    </div>
  );
}

/**
 * Compact Expand all / Collapse all trigger for any recursive `RTable` toolbar.
 */
export function TreeExpandAllButton({
  allExpanded,
  hasExpandable,
  onToggleAll,
  className,
}: {
  allExpanded: boolean;
  hasExpandable: boolean;
  onToggleAll: () => void;
  className?: string;
}) {
  if (!hasExpandable) return null;
  const Icon = allExpanded ? CollapseAllIcon : ExpandAllIcon;
  return (
    <Button
      type="button"
      variant="outline"
      size="xs"
      className={className}
      onClick={onToggleAll}
    >
      <Icon aria-hidden="true" className="size-3.5" />
      {allExpanded ? "Collapse" : "Expand all"}
    </Button>
  );
}
