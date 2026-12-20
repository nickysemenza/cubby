import { cn } from "cn";
import type { ReactNode } from "react";

import { BlockedIcon } from "~/ui/icons/blocked.gen";
import { CloseIcon } from "~/ui/icons/close.gen";
import { NotStartedIcon } from "~/ui/icons/not-started.gen";

type SourceStatus =
  | "deciding"
  | "context"
  | "skipped"
  | "unconsulted"
  | "blocked"
  | "gap"
  | "failed";

/**
 * Each status has its own shape, so none rests on color alone: a filled dot
 * decides, a hollow dot was skipped, a small dash was never consulted, a
 * dashed ring is a gap, a barred circle is blocked and a cross failed.
 */
function StatusMarker({ status }: { status: SourceStatus }) {
  switch (status) {
    case "deciding":
      return <span className="size-2 rounded-full bg-foreground" />;
    case "context":
      return <span className="size-1.5 rounded-full bg-muted-foreground" />;
    case "skipped":
      return (
        <span className="size-2 rounded-full border border-hairline-strong" />
      );
    case "unconsulted":
      return <span className="h-px w-2 rounded-full bg-hairline-strong" />;
    case "gap":
      return (
        <NotStartedIcon weight="bold" className="size-3 text-foreground" />
      );
    case "blocked":
      return <BlockedIcon weight="bold" className="size-3 text-destructive" />;
    case "failed":
      return <CloseIcon weight="bold" className="size-2.5 text-destructive" />;
  }
}

/**
 * One ordered evidence chain: Why this value's levels, the machinery panel's
 * gaps and inputs, and read-only image strips. `statusLabel` prints the row's
 * status as a quiet word before the source's name; without it the status is
 * announced only. The rail runs between markers (never behind them), so it
 * needs no surface color to hide it, and a lone row draws no rail at all.
 */
export function SourceStack({
  rows,
  label = "Value sources",
}: {
  rows: readonly {
    key: string;
    status: SourceStatus;
    statusLabel?: string;
    title: ReactNode;
    children?: ReactNode;
  }[];
  label?: string;
}) {
  return (
    <ol aria-label={label} className="grid gap-0 text-xs">
      {rows.map((row) => (
        <li
          key={row.key}
          data-source-status={row.status}
          className={cn(
            "relative grid min-h-8 grid-cols-[12px_minmax(0,1fr)] gap-x-2 py-2",
            // Rail into the marker (from the row's top) and out of it (to
            // the row's bottom); the first row has no rail in, the last none out.
            "before:absolute before:top-0 before:left-[5.5px] before:h-[10px] before:w-px before:bg-border first:before:hidden",
            "after:absolute after:top-[22px] after:bottom-0 after:left-[5.5px] after:w-px after:bg-border last:after:hidden",
          )}
        >
          <span
            aria-hidden="true"
            className="mt-0.5 flex size-3 items-center justify-center"
          >
            <StatusMarker status={row.status} />
          </span>
          <div className="grid min-w-0 gap-1">
            {row.title != null ? (
              <div
                className={cn(
                  "flex flex-wrap items-baseline gap-x-1.5 gap-y-0.5 text-foreground",
                  (row.status === "deciding" || row.status === "gap") &&
                    "font-medium",
                )}
              >
                {row.statusLabel ? (
                  <span className="shrink-0 text-xs font-normal text-muted-foreground">
                    {row.statusLabel}
                  </span>
                ) : null}
                {typeof row.title === "string" ? (
                  <span className="min-w-0 break-words">{row.title}</span>
                ) : (
                  row.title
                )}
                {row.statusLabel ? null : (
                  <span className="sr-only"> · {row.status}</span>
                )}
              </div>
            ) : (
              <span className="sr-only">{row.statusLabel ?? row.status}</span>
            )}
            {row.children}
          </div>
        </li>
      ))}
    </ol>
  );
}
