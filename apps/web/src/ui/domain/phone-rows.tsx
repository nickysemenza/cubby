import type { ReactNode } from "react";

import { Button } from "~/ui/primitives/button";

import { RecordHeading, RecordList, RecordRow } from "./record-list";

export type PhoneRow =
  | { kind: "group"; id: string; label: ReactNode; count?: number }
  | {
      kind: "row";
      id: string;
      media?: ReactNode;
      title: ReactNode;
      /** One quiet line, in order; leave unknown values out. */
      detail: readonly { id: string; node: ReactNode }[];
      trailing?: ReactNode;
      /** Trailing row-level menu or control, outside the row's stretched link. */
      actions?: ReactNode;
      /** Full width beneath the row, such as what the row's own control opened. */
      below?: ReactNode;
    };

/**
 * A record table at phone width: name and amount, then one line of detail.
 * `onShowTable` offers the full, sortable table where nothing else does.
 */
export function PhoneRows({
  rows,
  label,
  held,
  onShowTable,
}: {
  rows: readonly PhoneRow[];
  label: string;
  /** Says how many rows this list leaves out, under the last one. */
  held?: ReactNode;
  onShowTable?: () => void;
}) {
  return (
    <RecordList
      aria-label={label}
      data-testid="phone-rows"
      className="phone-rows"
      footer={
        held || onShowTable ? (
          <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-3">
            {held}
            {onShowTable ? (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="-ms-2.25 w-fit px-2 text-link"
                onClick={onShowTable}
              >
                Show as table
              </Button>
            ) : null}
          </div>
        ) : null
      }
    >
      {rows.map((row) =>
        row.kind === "group" ? (
          <RecordHeading key={row.id} label={row.label} count={row.count} />
        ) : (
          <RecordRow
            key={row.id}
            leading={row.media}
            primary={row.title}
            clip={false}
            secondary={
              row.detail.length > 0 ? (
                // Each separator leads its item, and the clip hides the one at
                // the start of every line, wrapped lines included.
                <span className="block min-w-0 overflow-x-clip">
                  <span className="-ms-4 flex min-w-0 flex-wrap items-center gap-y-1">
                    {row.detail.map(({ id, node }) => (
                      <span
                        key={id}
                        className="relative inline-flex max-w-full shrink-0 items-center ps-4 whitespace-nowrap"
                      >
                        <span aria-hidden className="absolute start-1.5">
                          ·
                        </span>
                        <span className="min-w-0 truncate">{node}</span>
                      </span>
                    ))}
                  </span>
                </span>
              ) : null
            }
            trailing={row.trailing}
            actions={row.actions}
            detail={row.below}
          />
        ),
      )}
    </RecordList>
  );
}
