import type {
  ProjectReportCostSplit,
  ProjectReportPhaseSpend,
} from "@cubby/schemas/project-report";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { sumBy } from "es-toolkit";
import { useState, type ReactNode } from "react";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { formatCount } from "~/lib/number-format";
import {
  StaticTable,
  type StaticTableColumn,
} from "~/ui/data-ink/table/static-table";
import { Button } from "~/ui/primitives/button";

import {
  ESTIMATE_COLOR,
  money,
  moneyRange,
  PAID_COLOR,
  REPORT_COST_LABELS,
  ReportBar,
} from "./report-parts";

/** Vendors shown before the rest fold into one row. */
const VENDOR_ROWS = 4;

interface CostRow {
  key: string;
  label: ReactNode;
  /** Totals carry a bar; vendor rows sit under the total they add up to. */
  total: boolean;
  /** Null when an estimate does not split its price. */
  services: number | null;
  materials: number | null;
  tools: number | null;
  net: number;
}

const figure = (value: number | null) =>
  value === null || Math.abs(value) < 0.5 ? (
    <span className="text-muted-foreground">–</span>
  ) : (
    money(value)
  );

const sumSplits = (
  rows: readonly ProjectReportCostSplit[],
): ProjectReportCostSplit => ({
  materials: sumBy(rows, (row) => row.materials),
  services: sumBy(rows, (row) => row.services),
  tools: sumBy(rows, (row) => row.tools),
  net: sumBy(rows, (row) => row.net),
});

/** One phase's money: who was paid for what, against the hands-off price. */
export function PhaseCosts({
  allocation,
  scale,
}: {
  allocation: ProjectReportPhaseSpend;
  scale: number;
}) {
  const [expanded, setExpanded] = useState(false);
  const { vendors, handsOff, handsOffMaterials } = allocation;
  // Folding a single vendor would save no space.
  const folds = vendors.length > VENDOR_ROWS + 1;
  const shown = folds && !expanded ? vendors.slice(0, VENDOR_ROWS) : vendors;
  const rest = vendors.slice(shown.length);
  const label = (name: string, value: number, estimated: boolean) => (
    <span className="flex flex-col gap-1">
      {name}
      <span className="relative block h-2">
        <ReportBar
          value={value}
          scale={scale}
          color={estimated ? ESTIMATE_COLOR : PAID_COLOR}
          pattern={estimated ? "dots" : undefined}
        />
      </span>
    </span>
  );
  const rows: CostRow[] = [
    {
      ...allocation,
      key: "paid",
      label: label("Paid", allocation.net, false),
      total: true,
    },
    ...shown.map((vendor) => ({
      ...vendor,
      key: vendor.id ?? "none",
      label:
        vendor.id && vendor.name ? (
          <EntityRefLink
            entity="vendor"
            id={vendor.id}
            name={vendor.name}
            bare
            className="[&>span]:whitespace-normal"
          />
        ) : (
          "No vendor recorded"
        ),
      total: false,
    })),
    ...(rest.length > 0
      ? [
          {
            ...sumSplits(rest),
            key: "rest",
            label: countLabel(rest.length, "other vendor", { formatted: true }),
            total: false,
          },
        ]
      : []),
    ...(handsOff
      ? [
          {
            key: "hands-off",
            label: label("Hands-off", handsOff.likely, true),
            total: true,
            services:
              handsOffMaterials === null
                ? null
                : handsOff.likely - handsOffMaterials,
            materials: handsOffMaterials,
            tools: null,
            net: handsOff.likely,
          },
        ]
      : []),
  ];
  const amount = (
    id: "services" | "materials" | "tools",
    header: string,
  ): StaticTableColumn<CostRow> => ({
    id,
    header,
    numeric: true,
    hidden: rows.every((row) => Math.abs(row[id] ?? 0) < 0.5),
    cell: (row) => figure(row[id]),
  });
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <StaticTable
        aria-label="Paid and hands-off cost by vendor and type"
        rows={rows}
        rowKey={(row) => row.key}
        stickyFirstColumn
        className="text-xs"
        headClassName="px-1 first:pl-0 last:pr-0 sm:px-1.5"
        cellClassName="px-1 py-1.5 align-top first:pl-0 last:pr-0 sm:px-1.5"
        rowClassName={(row) => (row.total ? "font-medium" : undefined)}
        columns={(col) => [
          {
            id: "who",
            header: <span className="sr-only">Vendor</span>,
            rowHeader: true,
            cellClassName: "h-auto w-full min-w-20 whitespace-normal",
            cell: (row) =>
              row.total ? (
                row.label
              ) : (
                <span className="block pl-2 font-normal text-foreground-secondary">
                  {row.label}
                </span>
              ),
          },
          amount("services", REPORT_COST_LABELS.services),
          amount("materials", REPORT_COST_LABELS.materials),
          amount("tools", REPORT_COST_LABELS.tools),
          col.number("Total", (row) => money(row.net)),
        ]}
      />
      {folds ? (
        <Button
          variant="ghost"
          size="sm"
          className="self-start print:hidden"
          aria-expanded={expanded}
          onClick={() => setExpanded((open) => !open)}
        >
          {expanded
            ? "Show fewer vendors"
            : `Show all ${formatCount(vendors.length)} vendors`}
        </Button>
      ) : null}
      {handsOff && handsOff.low !== handsOff.high ? (
        <p className="text-xs text-muted-foreground">
          The hands-off estimate runs {moneyRange(handsOff)}.
        </p>
      ) : null}
    </div>
  );
}
