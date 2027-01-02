import { publicImageUrl } from "@cubby/schemas/image-summary";
import {
  WORKED_BY_LABELS,
  workedByValues,
  type ProjectReportOut,
  type WorkedBy,
} from "@cubby/schemas/project-report";
import { cn } from "cn";
import type { ReactNode } from "react";

import { formatDateSpan } from "~/lib/date-span";
import { formatCompactCurrency } from "~/lib/number-format";
import { Image } from "~/ui/domain/image";
import { LazyTooltip } from "~/ui/primitives/tooltip";

import { axisPosition, bucketSums, type ReportBucket } from "./report-figures";
import {
  money,
  PAID_COLOR,
  WORKED_BY_COLOR,
  WorkedByLabel,
} from "./report-parts";
import type { ReportPhoto } from "./report-photos";

export interface TimelineRow {
  key: string;
  name: ReactNode;
  start: string;
  end: string;
  /** Paid, printed beside the bar; omitted for a task. */
  net?: number;
  workedBy?: WorkedBy;
  photo?: ReportPhoto | undefined;
  /** A dated task draws a point, not a span. */
  point?: boolean;
  onSelect?: () => void;
}

const GRID = "grid min-w-0 gap-x-4 @2xl:grid-cols-[13rem_minmax(0,1fr)]";

/** Phases, sub-projects or dated tasks over the same months as the spend. */
export function ReportTimeline({
  report,
  buckets,
  rows,
}: {
  report: ProjectReportOut;
  buckets: readonly ReportBucket[];
  rows: readonly TimelineRow[];
}) {
  const spend = bucketSums(buckets, report.months, report.monthly);
  const peak = Math.max(1, ...spend);
  const trough = Math.min(0, ...spend);
  const negativeExtent = Math.abs(trough);
  const columns = {
    gridTemplateColumns: `repeat(${buckets.length}, minmax(0, 1fr))`,
  };
  const people = workedByValues.filter((value) =>
    rows.some((row) => row.workedBy === value),
  );
  return (
    <div className="flex min-w-0 flex-col gap-4">
      <div className="flex min-w-0 flex-col">
        <div className={GRID}>
          <span className="hidden @2xl:block" />
          <div
            className="grid border-b border-border pb-1.5 text-2xs text-muted-foreground @2xl:text-xs"
            style={columns}
          >
            {buckets.map((bucket) => (
              <span key={bucket.key} className="truncate pl-1">
                {bucket.label}
              </span>
            ))}
          </div>
        </div>
        {rows.map((row) => (
          <TimelineRowView key={row.key} row={row} buckets={buckets} />
        ))}
        <div className={cn(GRID, "pt-5")}>
          <span className="self-end pb-1 text-sm font-medium">Spend</span>
          <ul
            aria-label="Spend by period"
            className="relative m-0 grid h-28 list-none p-0"
            style={columns}
          >
            {buckets.map((bucket, index) => {
              const value = spend[index] ?? 0;
              const positivePct = value > 0 ? (value / peak) * 100 : 0;
              const negativePct =
                value < 0 && negativeExtent > 0
                  ? (Math.abs(value) / negativeExtent) * 100
                  : 0;
              const summaryText = `${bucket.label}: ${money(value)}`;
              return (
                <li key={bucket.key} className="flex h-full min-w-0 flex-col">
                  <LazyTooltip content={summaryText}>
                    <button
                      type="button"
                      aria-label={summaryText}
                      className="flex h-full w-full min-w-0 cursor-default flex-col items-center rounded-chip outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      <span
                        aria-hidden
                        className={cn(
                          "h-4 shrink-0 font-mono text-2xs leading-4 tabular-nums",
                          value < 0 && "text-positive",
                          buckets.length > 9 && "@max-2xl:sr-only",
                        )}
                      >
                        {value === 0 ? "" : formatCompactCurrency(value)}
                      </span>
                      <div className="flex w-full min-w-0 flex-1 flex-col">
                        <div
                          className="flex w-full items-end justify-center border-b border-foreground"
                          style={{ flexGrow: peak, flexBasis: 0 }}
                        >
                          {value > 0 ? (
                            <span
                              aria-hidden
                              className="w-3/5 rounded-t-[3px] [print-color-adjust:exact]"
                              style={{
                                height: `max(2px, ${positivePct}%)`,
                                backgroundColor: PAID_COLOR,
                              }}
                            />
                          ) : null}
                        </div>
                        {negativeExtent > 0 ? (
                          <div
                            className="flex w-full items-start justify-center"
                            style={{ flexGrow: negativeExtent, flexBasis: 0 }}
                          >
                            {value < 0 ? (
                              <span
                                aria-hidden
                                className="w-3/5 rounded-b-[3px] [print-color-adjust:exact]"
                                style={{
                                  height: `max(2px, ${negativePct}%)`,
                                  backgroundColor: "var(--positive)",
                                }}
                              />
                            ) : null}
                          </div>
                        ) : null}
                      </div>
                    </button>
                  </LazyTooltip>
                </li>
              );
            })}
          </ul>
        </div>
      </div>
      {people.length > 0 ? (
        <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
          <span>Who did the work</span>
          {people.map((value) => (
            <WorkedByLabel key={value} value={value} />
          ))}
        </div>
      ) : null}
    </div>
  );
}

function TimelineRowView({
  row,
  buckets,
}: {
  row: TimelineRow;
  buckets: readonly ReportBucket[];
}) {
  const left = axisPosition(buckets, row.start);
  const right = Math.max(left + 0.8, axisPosition(buckets, row.end));
  const color = row.workedBy
    ? WORKED_BY_COLOR[row.workedBy]
    : "var(--series-4)";
  const name = (
    <>
      {row.photo ? (
        <Image
          src={publicImageUrl(row.photo)}
          alt=""
          displayWidth={96}
          preview={false}
          fit="cover"
          className="size-10 shrink-0 rounded-well @max-2xl:hidden"
        />
      ) : null}
      <span className="min-w-0 text-sm font-medium text-pretty">
        {row.name}
        <span className="sr-only">
          , {formatDateSpan(row.start, row.end)}
          {row.workedBy ? `, ${WORKED_BY_LABELS[row.workedBy]}` : null}
        </span>
      </span>
    </>
  );
  const spansTrack = left < 15 && right > 82;
  const label =
    row.net === undefined ? null : (
      <span
        className={cn(
          "absolute top-1/2 -translate-y-1/2 font-mono text-xs whitespace-nowrap tabular-nums",
          spansTrack && "rounded-chip bg-sheet/90 px-1 text-foreground-strong",
        )}
        style={
          spansTrack
            ? { right: "0.25rem" }
            : right > 82
              ? { right: `${101 - left}%` }
              : { left: `${right + 1}%` }
        }
      >
        {formatCompactCurrency(row.net)}
      </span>
    );
  return (
    <div
      className={cn(
        GRID,
        "break-inside-avoid items-center border-b border-hairline-soft py-1.5",
      )}
    >
      {row.onSelect ? (
        <button
          type="button"
          onClick={row.onSelect}
          className="flex min-h-10 min-w-0 items-center gap-2.5 rounded-control text-left outline-none hover:text-link focus-visible:ring-2 focus-visible:ring-ring"
        >
          {name}
        </button>
      ) : (
        <span className="flex min-h-8 min-w-0 items-center gap-2.5">
          {name}
        </span>
      )}
      <span
        className="relative block h-7"
        style={{
          backgroundImage:
            "linear-gradient(to right, var(--hairline-soft) 1px, transparent 1px)",
          backgroundSize: `${100 / buckets.length}% 100%`,
        }}
      >
        {row.point ? (
          <span
            aria-hidden
            className="absolute top-1/2 size-2.5 -translate-1/2 rounded-full [print-color-adjust:exact]"
            style={{ left: `${left}%`, backgroundColor: color }}
          />
        ) : (
          <span
            aria-hidden
            className="absolute inset-y-1 rounded-chip [print-color-adjust:exact]"
            style={{
              left: `${left}%`,
              width: `${right - left}%`,
              backgroundColor: color,
            }}
          />
        )}
        {label}
      </span>
    </div>
  );
}
