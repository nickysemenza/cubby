import type { ReactNode } from "react";

import { ChipCluster } from "~/ui/records/chip-cluster";
import { NoneValue } from "~/ui/text/none-value";

/**
 * A one-line ChipCluster over arbitrary items: at most `maxItems` chips, the
 * rest behind its "+N" popover. New callers build `ChipCluster` items with
 * labels directly; this adapter has no labels to name the hidden chips with.
 */
export function TruncatedList<T>({
  items,
  maxItems,
  renderItem,
  renderOverflowItem,
  className,
  gap,
}: {
  items: T[];
  maxItems?: number;
  renderItem: (item: T, index: number) => ReactNode;
  renderOverflowItem?: (item: T, index: number) => ReactNode;
  className?: string;
  gap?: string;
}) {
  if (items.length === 0) return <NoneValue />;
  return (
    <ChipCluster
      lines={1}
      limit={maxItems ?? null}
      className={[gap, className].filter(Boolean).join(" ")}
      items={items.map((item, index) => ({
        key: String(index),
        node: renderItem(item, index),
        overflow: renderOverflowItem?.(item, index),
      }))}
    />
  );
}
