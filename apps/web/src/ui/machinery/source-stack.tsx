import { cn } from "cn";
import type { ReactNode } from "react";

import { BlockedIcon } from "~/ui/icons/blocked.gen";
import { CloseIcon } from "~/ui/icons/close.gen";
import { NotStartedIcon } from "~/ui/icons/not-started.gen";

type SourceStatus =
  | "deciding"
  | "context"
  | "inferred"
  | "skipped"
  | "unconsulted"
  | "blocked"
  | "gap"
  | "failed";

/**
 * Each status has its own shape, so none rests on color alone: a filled dot
 * decides, a hollow dot was skipped or inferred, a small dash was never
 * consulted, a dashed ring is a gap, a barred circle is blocked and a cross
 * failed.
 */
function StatusMarker({ status }: { status: SourceStatus }) {
  switch (status) {
    case "deciding":
      return <span className="size-2 rounded-full bg-foreground" />;
    case "context":
      return <span className="size-1.5 rounded-full bg-muted-foreground" />;
    case "inferred":
    case "skipped":
      return (
        <span className="size-2 rounded-full border border-input-border" />
      );
    case "unconsulted":
      return <span className="h-px w-2 rounded-full bg-input-border" />;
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

export interface SourceStackRow {
  key: string;
  status: SourceStatus;
  statusLabel?: string;
  /** Custom marker (such as a step number) replacing the default status dot. */
  marker?: ReactNode;
  /** Rail entering this row from the previous row. Defaults to solid. */
  connector?: "solid" | "dashed";
  /** Set false when the row already speaks its own state visually. */
  announceStatus?: boolean;
  title: ReactNode;
  children?: ReactNode;
  highlighted?: boolean;
  dimmed?: boolean;
  className?: string;
}

/**
 * One ordered evidence chain: Why this value's levels, the machinery panel's
 * gaps and inputs, record trace chains, and read-only image strips.
 * `statusLabel` prints the row's status as a quiet word before the source's
 * name; without it the status is announced only (omitted when a custom
 * `marker` owns its own label). The rail runs between markers (never behind
 * them), so it needs no surface color to hide it, and a lone row draws no rail
 * at all.
 */
export function SourceStack({
  rows,
  label = "Value sources",
  markerSize = "dot",
}: {
  rows: readonly SourceStackRow[];
  label?: string;
  markerSize?: "dot" | "badge";
}) {
  const badge = markerSize === "badge";
  return (
    <ol aria-label={label} className="grid min-w-0 gap-0 text-xs">
      {rows.map((row, index) => {
        const incomingDashed = row.connector === "dashed";
        const outgoingDashed = rows[index + 1]?.connector === "dashed";
        return (
          <li
            key={row.key}
            data-source-status={row.status}
            data-source-connector={row.connector}
            data-highlighted={row.highlighted || undefined}
            data-dimmed={row.dimmed || undefined}
            className={cn(
              "relative grid min-w-0",
              badge
                ? "min-h-9 grid-cols-[20px_minmax(0,1fr)] gap-x-2.5 rounded-control px-1.5 py-2"
                : "min-h-8 grid-cols-[12px_minmax(0,1fr)] gap-x-2 py-2",
              // Rail into the marker (from the row's top) and out of it (to
              // the row's bottom); the first row has no rail in, the last none out.
              badge
                ? "before:absolute before:top-0 before:left-[15.5px] before:h-[8px] before:w-0 before:border-l first:before:hidden"
                : "before:absolute before:top-0 before:left-[5.5px] before:h-[10px] before:w-0 before:border-l first:before:hidden",
              incomingDashed
                ? "before:border-dashed before:border-hairline-strong"
                : "before:border-border",
              badge
                ? "after:absolute after:top-[28px] after:bottom-0 after:left-[15.5px] after:w-0 after:border-l last:after:hidden"
                : "after:absolute after:top-[22px] after:bottom-0 after:left-[5.5px] after:w-0 after:border-l last:after:hidden",
              outgoingDashed
                ? "after:border-dashed after:border-hairline-strong"
                : "after:border-border",
              (row.highlighted || row.dimmed) &&
                "motion-safe:transition-[background-color,opacity] motion-safe:duration-(--brand-motion-fast) motion-safe:ease-cozy",
              row.highlighted && "bg-row-current",
              row.dimmed && "opacity-65",
              row.className,
            )}
          >
            <span
              aria-hidden="true"
              className={cn(
                "flex items-center justify-center",
                badge ? "size-5" : "mt-0.5 size-3",
              )}
            >
              {row.marker ?? <StatusMarker status={row.status} />}
            </span>
            <div className="grid min-w-0 gap-1">
              {row.title != null ? (
                <div
                  className={cn(
                    "flex min-w-0 flex-wrap items-baseline gap-x-1.5 gap-y-0.5 text-foreground",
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
                  {row.statusLabel ||
                  row.marker != null ||
                  row.announceStatus === false ? null : (
                    <span className="sr-only"> · {row.status}</span>
                  )}
                </div>
              ) : (
                <span className="sr-only">{row.statusLabel ?? row.status}</span>
              )}
              {row.children}
            </div>
          </li>
        );
      })}
    </ol>
  );
}
