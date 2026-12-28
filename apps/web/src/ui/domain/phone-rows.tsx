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
    };

/**
 * A record table at phone width: name and amount, then one line of detail.
 * `onShowTable` offers the full, sortable table where nothing else does.
 */
export function PhoneRows({
  rows,
  label,
  onShowTable,
}: {
  rows: readonly PhoneRow[];
  label: string;
  onShowTable?: () => void;
}) {
  return (
    <RecordList
      aria-label={label}
      data-testid="phone-rows"
      className="phone-rows"
      footer={
        onShowTable ? (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="-ms-2.25 w-fit px-2 text-link"
            onClick={onShowTable}
          >
            Show as table
          </Button>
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
                <span className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1">
                  {row.detail.map(({ id, node }, index) => (
                    <span
                      key={id}
                      className="inline-flex max-w-full shrink-0 items-center gap-1.5 whitespace-nowrap"
                    >
                      <span className="min-w-0 truncate">{node}</span>
                      {index < row.detail.length - 1 ? (
                        <span aria-hidden>·</span>
                      ) : null}
                    </span>
                  ))}
                </span>
              ) : null
            }
            trailing={row.trailing}
          />
        ),
      )}
    </RecordList>
  );
}
