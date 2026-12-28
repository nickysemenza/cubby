import type {
  ProjectReportOut,
  ProjectReportTrade,
} from "@cubby/schemas/project-report";
import { cn } from "cn";
import { useMemo, type ReactNode } from "react";

import { useTradeOptions } from "~/entity/presentation/trade-options";
import { CurrencyValue } from "~/ui/data-ink/currency-value";
import {
  StaticTable,
  type StaticTableColumn,
} from "~/ui/data-ink/table/static-table";
import { NoneValue } from "~/ui/primitives/none-value";

import type { ReportBudget } from "./project-report";
import { comparedRange } from "./report-figures";
import { heatCellClass } from "./report-parts";

type Column = StaticTableColumn<ProjectReportTrade>;

const COST_COLUMNS = [
  ["materials", "Materials"],
  ["services", "Services"],
  ["tools", "Tools"],
] as const;

const NONE = <NoneValue />;

/** Whole dollars, with the exact amount on hover. */
const amount = (value: number, className?: string) => (
  <CurrencyValue
    value={value}
    decimals={0}
    interactive={false}
    className={className}
  />
);

/** What hiring out would have added: green where doing it yourself cost less. */
const difference = (value: number) => {
  if (Math.abs(value) < 0.5) return NONE;
  return (
    <CurrencyValue
      value={value}
      decimals={0}
      interactive={false}
      tone={false}
      className={value > 0 ? "text-positive" : "text-warning-ink"}
    />
  );
};

/** Every trade by cost type, shaded by size, beside what hiring it out may cost. */
export function CostStatement({
  report,
  budget,
  notes,
}: {
  report: ProjectReportOut;
  budget: ReportBudget | null;
  notes: ReactNode;
}) {
  const trades = useTradeOptions();
  const icons = useMemo(
    () => new Map(trades.map(({ value, icon }) => [value, icon])),
    [trades],
  );
  const { comparison } = report;
  const max = Math.max(
    0,
    ...report.trades.flatMap((row) => COST_COLUMNS.map(([key]) => row[key])),
  );
  const unpriced = comparison ? report.net - comparison.paid : 0;
  const columns: Column[] = [
    {
      id: "trade",
      header: "Trade",
      rowHeader: true,
      footer: "Total",
      cell: (row) => (
        <span className="flex items-center gap-2 font-medium whitespace-nowrap text-foreground">
          <span
            aria-hidden
            className="flex size-4 shrink-0 items-center justify-center leading-none @max-2xl:hidden [&>*]:block"
          >
            {icons.get(row.trade ?? "")}
          </span>
          {row.label}
        </span>
      ),
    },
    ...COST_COLUMNS.map(([key, header]): Column => ({
      id: key,
      header,
      numeric: true,
      cellProps: (row) => ({ className: heatCellClass(row[key], max) }),
      cell: (row) => (Math.abs(row[key]) < 0.5 ? NONE : amount(row[key])),
      footer: amount(report.trades.reduce((sum, row) => sum + row[key], 0)),
    })),
    {
      id: "net",
      header: "Paid",
      numeric: true,
      cellClassName: "font-semibold",
      cell: (row) => amount(row.net),
      footer: amount(report.net),
    },
    ...(comparison
      ? ([
          {
            id: "handsOff",
            header: "Hired out",
            numeric: true,
            cell: (row) => {
              const compared = comparedRange(row, comparison);
              return compared ? amount(compared.likely) : NONE;
            },
            footer: amount(comparison.direct.likely),
          },
          {
            id: "difference",
            header: "Difference",
            numeric: true,
            cell: (row) => {
              const compared = comparedRange(row, comparison);
              return compared ? difference(compared.likely - row.net) : NONE;
            },
            footer: difference(comparison.savedAfterTools.likely),
          },
        ] satisfies Column[])
      : []),
  ];
  const facts: [string, number][] = [
    ...(budget && budget.credits > 0
      ? ([
          ["Recorded charges", budget.actual],
          ["Credits and refunds", -budget.credits],
        ] satisfies [string, number][])
      : []),
    ["Paid, after credits", report.net],
    ...(report.committed > 0
      ? ([["Planned, not in any total", report.committed]] satisfies [
          string,
          number,
        ][])
      : []),
  ];
  return (
    <div className="flex min-w-0 flex-col gap-5">
      <StaticTable
        aria-label="Costs by trade"
        className="border-separate border-spacing-x-0.5 border-spacing-y-0.5 text-sm"
        headClassName="px-2 text-xs text-muted-foreground"
        cellClassName="h-8 px-2 py-0"
        footerClassName="border-t border-t-foreground px-2 font-semibold text-foreground"
        rows={report.trades}
        rowKey={(row) => row.trade ?? "none"}
        stickyFirstColumn
        columns={columns}
      />
      {comparison ? (
        <p className="max-w-[64ch] text-xs text-pretty text-muted-foreground">
          Stronger shading means a larger amount. Hired out is an estimate. A
          green difference is what doing it yourself likely saved.
          {Math.abs(unpriced) >= 1 ? (
            <>
              {" "}
              The estimate does not cover {amount(unpriced)} of what you paid,
              so the total difference leaves it out.
            </>
          ) : null}
        </p>
      ) : null}
      {facts.length > 1 ? (
        <dl className="m-0 max-w-md text-sm">
          {facts.map(([label, value]) => (
            <div
              key={label}
              className={cn(
                "flex justify-between gap-6 border-t border-hairline-soft py-1.5",
                label.startsWith("Paid") && "font-semibold",
              )}
            >
              <dt>{label}</dt>
              <dd className="font-mono tabular-nums">{amount(value)}</dd>
            </div>
          ))}
        </dl>
      ) : null}
      {notes}
    </div>
  );
}
