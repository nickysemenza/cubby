import { publicImageUrl } from "@cubby/schemas/image-summary";
import type { ProjectReportOut } from "@cubby/schemas/project-report";
import { cn } from "cn";
import type { ReactNode } from "react";

import { Image } from "~/ui/domain/image";

import { monthLabel } from "../project-formatting";
import { money } from "./report-parts";
import type { ReportPhoto } from "./report-photos";

export interface CoverFigure {
  key: string;
  label: string;
  value: string;
  hint?: string | undefined;
}

/**
 * The report's cover. It scopes the dark appearance, so its surface, inks and
 * series colors stay the shared tokens in both themes and on paper.
 */
export function ReportCover({
  name,
  meta,
  lead,
  figures,
  photo,
  report,
  estimate,
}: {
  name: string;
  meta: ReactNode;
  lead: ReactNode;
  figures: readonly CoverFigure[];
  photo: ReportPhoto | undefined;
  report: ProjectReportOut;
  estimate: number | null;
}) {
  const illustrated = photo !== undefined || report.months.length > 0;
  return (
    <header
      data-theme="dark"
      className={cn(
        "grid min-w-0 break-inside-avoid overflow-hidden rounded-sheet text-foreground [print-color-adjust:exact]",
        illustrated &&
          "@4xl:min-h-[30rem] @4xl:grid-cols-[5fr_7fr] print:grid-cols-2",
      )}
      style={{
        backgroundColor:
          "color-mix(in oklch, var(--brand-domain-house) 13%, var(--brand-canvas))",
      }}
    >
      <div className="flex min-w-0 flex-col justify-between gap-8 p-5 @4xl:p-9">
        <div className="flex min-w-0 flex-col gap-4">
          <h2 className="m-0 hidden font-editorial text-[clamp(2rem,5.4cqw,3.75rem)] leading-[1.04] font-medium tracking-[-0.02em] text-balance [overflow-wrap:anywhere] text-foreground print:block">
            {name}
          </h2>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-sm text-foreground-secondary">
            {meta}
          </div>
          {lead ? (
            <p className="max-w-[42ch] text-lg/6 text-pretty text-foreground-secondary">
              {lead}
            </p>
          ) : null}
        </div>
        <dl className="flex flex-col">
          {figures.map((figure) => (
            <div
              key={figure.key}
              className="flex flex-wrap items-baseline justify-between gap-x-4 border-t border-hairline-strong py-2"
            >
              <dt className="text-sm text-foreground-secondary">
                {figure.label}
              </dt>
              <dd className="ml-auto text-right">
                <span className="font-mono text-lg tabular-nums">
                  {figure.value}
                </span>
                {figure.hint ? (
                  <span className="block text-xs text-muted-foreground">
                    {figure.hint}
                  </span>
                ) : null}
              </dd>
            </div>
          ))}
        </dl>
      </div>
      {photo ? (
        <Image
          src={publicImageUrl(photo)}
          alt={`Cover photo of ${name}`}
          displayWidth={1200}
          preview={false}
          fit="cover"
          className="aspect-[4/3] h-full w-full @4xl:aspect-auto print:aspect-auto"
        />
      ) : illustrated ? (
        <RunningSpend report={report} estimate={estimate} />
      ) : null}
    </header>
  );
}

/** Cumulative spend as steps, against the budget when there is one. */
function RunningSpend({
  report,
  estimate,
}: {
  report: ProjectReportOut;
  estimate: number | null;
}) {
  const { months, monthly } = report;
  const points: number[] = [];
  let running = 0;
  for (const value of monthly) {
    running += value;
    points.push(running);
  }
  const peak = Math.max(estimate ?? 0, ...points, 1) * 1.08;
  const floor = Math.min(0, ...points);
  const y = (value: number) => 100 - ((value - floor) / (peak - floor)) * 100;
  const x = (index: number) => (index / points.length) * 100;
  const line = points
    .map((value, index) => `V${y(value)}H${x(index + 1)}`)
    .join("");
  const last = points.at(-1) ?? 0;
  const ends = [...new Set([...months.slice(0, 1), ...months.slice(-1)])];
  return (
    <figure
      className="m-0 flex min-h-64 min-w-0 flex-col gap-2 p-5 @4xl:p-9"
      aria-label={`Running total by month, ending at ${money(last)}${estimate ? ` against a budget of ${money(estimate)}` : ""}`}
    >
      <figcaption className="flex flex-wrap justify-between gap-x-4 text-sm text-foreground-secondary">
        <span>Running total</span>
        {estimate ? (
          <span className="flex items-center gap-1.5">
            <span
              aria-hidden
              className="w-4 border-t border-dashed border-foreground-secondary"
            />
            Budget {money(estimate)}
          </span>
        ) : null}
      </figcaption>
      <div className="relative min-h-40 flex-1">
        <svg
          aria-hidden
          viewBox="0 0 100 100"
          preserveAspectRatio="none"
          className="absolute inset-0 size-full overflow-visible"
        >
          <path
            d={`M0 ${y(0)}${line}V${y(0)}Z`}
            fill="var(--series-2)"
            fillOpacity={0.2}
          />
          <path
            d={`M0 ${y(0)}${line}`}
            fill="none"
            stroke="var(--series-2)"
            strokeWidth={2}
            vectorEffect="non-scaling-stroke"
          />
          {estimate ? (
            <path
              d={`M0 ${y(estimate)}H100`}
              fill="none"
              stroke="var(--foreground-secondary)"
              strokeDasharray="4 4"
              vectorEffect="non-scaling-stroke"
            />
          ) : null}
        </svg>
      </div>
      <div className="flex justify-between font-mono text-xs text-muted-foreground tabular-nums">
        {ends.map((month) => (
          <span key={month}>{monthLabel(month, "full")}</span>
        ))}
      </div>
    </figure>
  );
}
