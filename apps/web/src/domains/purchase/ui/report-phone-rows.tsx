import { useState, type ReactNode } from "react";

import type { RecordsBlock } from "~/entity/entity-detail/records-block";
import { ReportRefLink } from "~/entity/entity-detail/records-ledger";
import { useIsMobile } from "~/lib/hooks/use-mobile";
import { PhoneRows } from "~/ui/domain/phone-rows";
import { EmptyState } from "~/ui/primitives/empty-state";

/** A report's records in their own table, as two-line rows on a phone, or one line at zero. */
export function ReportTable({
  block,
  label,
  children,
}: {
  block: RecordsBlock;
  label: string;
  children: ReactNode;
}) {
  const mobile = useIsMobile();
  const [asTable, setAsTable] = useState(false);
  if (block.rows.length === 0)
    return <EmptyState size="inline">{block.empty}</EmptyState>;
  if (!mobile || asTable) return children;
  return (
    <PhoneRows
      label={label}
      rows={block.rows.map((row, index) => ({
        kind: "row",
        id: row.key ?? row.id ?? `${index}`,
        title:
          row.entity !== null && row.id !== null ? (
            <ReportRefLink
              reference={{ entity: row.entity, id: row.id }}
              text={row.title}
            />
          ) : (
            row.title
          ),
        detail: (row.lines ?? []).map((line) => ({
          id: line.text,
          node: line.text,
        })),
        trailing: (
          <span className="font-mono tabular-nums">{row.trailing}</span>
        ),
      }))}
      onShowTable={() => setAsTable(true)}
    />
  );
}
