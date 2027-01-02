import type { ProjectReportOut } from "@cubby/schemas/project-report";
import type { ReactNode } from "react";

import {
  AllocationBar,
  type AllocationSegment,
} from "~/ui/data-ink/allocation-bar";
import { ChartInlineLegend, ChartSwatch } from "~/ui/data-ink/chart-card";
import { StaticTable } from "~/ui/data-ink/table/static-table";

import { hireOutRows, uncoveredSpend } from "./report-figures";
import {
  ESTIMATE_COLOR,
  money,
  PAID_COLOR,
  roundedMoney,
  roundedRange,
} from "./report-parts";

const paidPart = (value: number): AllocationSegment => ({
  id: "paid",
  value,
  color: PAID_COLOR,
});
const extraPart = (value: number): AllocationSegment => ({
  id: "extra",
  value,
  color: ESTIMATE_COLOR,
  pattern: "dots",
});
const markupPart = (value: number): AllocationSegment => ({
  id: "markup",
  value,
  color: ESTIMATE_COLOR,
  pattern: "hatch",
});

function TotalRow({
  label,
  detail,
  value,
  children,
}: {
  label: string;
  detail?: ReactNode;
  value: string;
  children: ReactNode;
}) {
  return (
    <li className="grid break-inside-avoid grid-cols-1 items-center gap-x-4 gap-y-1.5 @2xl:grid-cols-[13rem_minmax(0,1fr)_7rem]">
      <span className="flex min-w-0 flex-col">
        <span className="text-sm font-medium">{label}</span>
        {detail ? (
          <span className="text-xs text-muted-foreground">{detail}</span>
        ) : null}
      </span>
      <span className="min-w-0">{children}</span>
      <span className="font-mono text-base font-medium tabular-nums @2xl:text-right">
        {value}
      </span>
    </li>
  );
}

type ReportComparison = NonNullable<ProjectReportOut["comparison"]>;

/** What was paid against what hiring it out may have cost, in total and by trade. */
export function HireOutCost({
  report,
  comparison,
}: {
  report: ProjectReportOut;
  comparison: ReportComparison;
}) {
  const { paid, direct, gcMarkup, withGc } = comparison;
  const rows = hireOutRows(report);
  const totalScale = Math.max(1, paid, direct.likely, withGc.likely);
  const tradeScale = Math.max(
    1,
    ...rows.flatMap((row) => [row.paid, row.hired]),
  );
  // The solid part never runs past the price the bar stands for.
  const toDirect = [
    paidPart(Math.min(paid, direct.likely)),
    extraPart(direct.likely - Math.max(0, paid)),
  ];
  const overpaid = rows.some((row) => row.paid > row.hired);
  return (
    <div className="flex min-w-0 flex-col gap-6">
      <div className="flex min-w-0 flex-col gap-4">
        <ChartInlineLegend
          className="pt-0"
          items={[
            { key: "paid", label: "What you paid", color: PAID_COLOR },
            {
              key: "extra",
              label: "Extra if hired out, estimated",
              color: ESTIMATE_COLOR,
              pattern: "dots",
            },
            {
              key: "markup",
              label: "General contractor markup, estimated",
              color: ESTIMATE_COLOR,
              pattern: "hatch",
            },
          ]}
        />
        <ol className="m-0 flex list-none flex-col gap-4 p-0">
          <TotalRow label="You paid" value={money(paid)}>
            <AllocationBar
              track={false}
              className="h-5"
              scale={totalScale}
              segments={[paidPart(paid)]}
            />
          </TotalRow>
          <TotalRow
            label="Hiring each trade"
            detail={roundedRange(direct)}
            value={roundedMoney(direct.likely)}
          >
            <AllocationBar
              track={false}
              className="h-5"
              scale={totalScale}
              segments={toDirect}
            />
          </TotalRow>
          <TotalRow
            label="Using a general contractor"
            detail={roundedRange(withGc)}
            value={roundedMoney(withGc.likely)}
          >
            <AllocationBar
              track={false}
              className="h-5"
              scale={totalScale}
              segments={[...toDirect, markupPart(gcMarkup.likely)]}
            />
          </TotalRow>
        </ol>
      </div>
      {rows.length > 0 ? (
        <div className="flex min-w-0 flex-col gap-2">
          <h4 className="text-base font-medium">
            Where the difference comes from
          </h4>
          <TradeRows rows={rows} scale={tradeScale} />
          {overpaid ? (
            <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
              <ChartSwatch
                color="var(--foreground)"
                mark="line"
                className="rotate-90"
              />
              The hired price, where you paid more than it
            </p>
          ) : null}
        </div>
      ) : null}
      <ScopeNote report={report} comparison={comparison} />
    </div>
  );
}

function TradeRows({
  rows,
  scale,
}: {
  rows: ReturnType<typeof hireOutRows>;
  scale: number;
}) {
  return (
    <StaticTable
      aria-label="Cost by trade"
      rows={rows}
      rowKey={(row) => row.key}
      stickyFirstColumn
      className="text-sm"
      columns={[
        {
          id: "trade",
          header: "Trade",
          rowHeader: true,
          cellClassName: "min-w-32 whitespace-normal font-medium",
          cell: (row) => (
            <div className="flex flex-col gap-1">
              <span>{row.label}</span>
              <AllocationBar
                track={false}
                className="h-4 @2xl:hidden"
                scale={scale}
                segments={[
                  paidPart(row.paid),
                  extraPart(row.hired - Math.max(0, row.paid)),
                ]}
                marker={row.paid > row.hired ? row.hired : undefined}
              />
            </div>
          ),
        },
        {
          id: "comparison",
          header: <span className="sr-only">Comparison bar</span>,
          headClassName: "hidden @2xl:table-cell w-full",
          cellClassName: "hidden @2xl:table-cell w-full min-w-36",
          cell: (row) => (
            <AllocationBar
              track={false}
              className="h-5"
              scale={scale}
              segments={[
                paidPart(row.paid),
                extraPart(row.hired - Math.max(0, row.paid)),
              ]}
              marker={row.paid > row.hired ? row.hired : undefined}
            />
          ),
        },
        {
          id: "paid",
          header: "You paid",
          numeric: true,
          cell: (row) => money(row.paid),
        },
        {
          id: "hired",
          header: "Hired out",
          numeric: true,
          cell: (row) => money(row.hired),
        },
        {
          id: "difference",
          header: "Difference",
          numeric: true,
          cellClassName: "font-medium",
          cell: (row) => {
            const difference = row.hired - row.paid;
            return `${difference >= 0.5 ? "+" : ""}${money(difference)}`;
          },
        },
      ]}
    />
  );
}

function ScopeNote({
  report,
  comparison,
}: {
  report: ProjectReportOut;
  comparison: ReportComparison;
}) {
  const unpriced = uncoveredSpend(report, comparison);
  const sentences = [
    comparison.tools > 0
      ? `What you paid includes ${money(comparison.tools)} of tools.`
      : null,
    unpriced !== null
      ? `The estimate does not cover ${money(unpriced)} of what you paid, so this leaves it out.`
      : null,
    report.committed > 0
      ? `This leaves out ${money(report.committed)} of planned spend.`
      : null,
  ].filter((sentence) => sentence !== null);
  if (sentences.length === 0) return null;
  return (
    <p className="max-w-[64ch] text-base text-pretty text-foreground-secondary">
      {sentences.join(" ")}
    </p>
  );
}
