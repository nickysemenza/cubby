import { useState, type ReactNode } from "react";

import type { ReferenceItem } from "~/entity/entity-references";
import {
  type LinkedRecord,
  LinkedRecordProvider,
} from "~/entity/preview/linked-record-context";
import { ChipCluster } from "~/ui/domain/chip-cluster";
import { useCompactFacts } from "~/ui/domain/facts";
import { RecordPillHost } from "~/ui/domain/record-pill";
import { Button } from "~/ui/primitives/button";

interface ReferencePreviewProps {
  items: readonly ReferenceItem[];
  limit: number | null;
  renderItem: (item: ReferenceItem) => ReactNode;
  /**
   * Table rows have a fixed height: wrap chips to at most two lines and count
   * the remainder instead of an expander that would grow the row.
   */
  singleLine?: boolean;
  /** Rendered after the chips, on the same line (e.g. a "View all" link). */
  trailing?: ReactNode;
}

/** A declaration bounds dense multi-reference cells without hiding the remaining records. */
export function ReferencePreview({
  linked,
  ...preview
}: ReferencePreviewProps & {
  /** What these records are to the one showing them; leads their previews. */
  linked?: LinkedRecord;
}) {
  return (
    <LinkedRecordProvider value={linked ?? null}>
      <ReferenceItems {...preview} />
    </LinkedRecordProvider>
  );
}

function ReferenceItems({
  items,
  limit,
  renderItem,
  singleLine = false,
  trailing,
}: ReferencePreviewProps) {
  const [expanded, setExpanded] = useState(false);
  const compactFacts = useCompactFacts();
  const visible = expanded || limit === null ? items : items.slice(0, limit);
  if (singleLine)
    return (
      <ChipCluster
        items={items.map((item) => ({
          key: item.id,
          label: item.name ?? item.id,
          node: renderItem(item),
        }))}
        limit={limit}
        trailing={trailing}
      />
    );
  const list = (
    <span
      className={
        compactFacts
          ? "flex max-w-full min-w-0 flex-wrap items-center gap-1"
          : "flex max-w-full min-w-0 flex-wrap items-center gap-x-2 gap-y-1"
      }
    >
      {visible.map((item) => (
        <span key={item.id} className="flex max-w-full min-w-0">
          {renderItem(item)}
        </span>
      ))}
      {limit !== null && items.length > limit && (
        <Button
          variant="ghost"
          size="xs"
          className="h-5 px-1 text-2xs text-muted-foreground"
          aria-expanded={expanded}
          onClick={(event) => {
            event.stopPropagation();
            setExpanded(!expanded);
          }}
        >
          {expanded ? "Show less" : `+${items.length - limit} more`}
        </Button>
      )}
      {trailing}
    </span>
  );
  // Compact inspector facts hold long email subjects / related records on one
  // clean truncated line instead of towering multi-line chip blocks. When a
  // single reference pill owns a full-width detail value by itself, opt into
  // word wrapping so the full name reads without truncation.
  if (compactFacts) return <RecordPillHost host="strip">{list}</RecordPillHost>;
  if (items.length === 1 && !trailing)
    return (
      <RecordPillHost host="default" wrap="words">
        {list}
      </RecordPillHost>
    );
  return list;
}
