import { FILTER_NONE } from "@cubby/schemas/filter-sentinel-fields";
import { publicImageUrl } from "@cubby/schemas/image-summary";
import type {
  ProjectReportOut,
  ProjectReportTrade,
} from "@cubby/schemas/project-report";
import { Link } from "@tanstack/react-router";
import { cn } from "cn";
import { useMemo, useState } from "react";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { HEAT_CLASSES, heatBucket } from "~/ui/data-ink/heat-scale";
import {
  StaticTable,
  type StaticTableColumn,
} from "~/ui/data-ink/table/static-table";
import { Image } from "~/ui/domain/image";
import { Picker } from "~/ui/forms/picker";

import { bucketSums, comparedRange, type ReportBucket } from "./report-figures";
import { money, moneyRange, WorkedByLabel } from "./report-parts";
import { photosOf, type PhotoById } from "./report-photos";

type MatrixView = "time" | "costType" | "handsOff";
const keyOf = (row: ProjectReportTrade) => row.trade ?? "none";

/** Every trade against time, cost type or the hands-off price, heat-shaded. */
export function MoneyMatrix({
  report,
  buckets,
  photos,
}: {
  report: ProjectReportOut;
  buckets: readonly ReportBucket[];
  photos: PhotoById;
}) {
  const [view, setView] = useState<MatrixView>("time");
  const [picked, setPicked] = useState<string | null>(null);
  const selected =
    report.trades.find((row) => keyOf(row) === picked) ?? report.trades[0];
  const columns = useMemo(
    () => matrixColumns(view, report, buckets),
    [view, report, buckets],
  );
  if (!selected) return null;
  return (
    <div className="flex min-w-0 flex-col gap-3">
      <Picker
        mode="segmented"
        label="Matrix columns"
        className="self-start print:hidden"
        value={view}
        onValueChange={(next) => setView((next as MatrixView | null) ?? "time")}
        options={[
          { value: "time", label: "Over time" },
          { value: "costType", label: "By cost type" },
          ...(report.comparison
            ? [{ value: "handsOff", label: "Against hands-off" }]
            : []),
        ]}
      />
      <div className="grid min-w-0 gap-6 @4xl:grid-cols-[minmax(0,1fr)_15rem]">
        <StaticTable
          aria-label="Spend by trade"
          rows={report.trades}
          rowKey={keyOf}
          stickyFirstColumn
          className="border-separate border-spacing-0.5 text-xs"
          headClassName="h-7 px-1.5 text-muted-foreground"
          cellClassName="h-7 px-1.5 py-0"
          footerClassName="px-1.5 font-mono tabular-nums"
          columns={[
            {
              id: "trade",
              header: "Trade",
              rowHeader: true,
              footer: "Total",
              footerClassName: "font-sans",
              cell: (row) => (
                <button
                  type="button"
                  aria-pressed={row === selected}
                  onClick={() => setPicked(keyOf(row))}
                  className="min-h-7 w-full text-left whitespace-nowrap outline-none hover:text-link focus-visible:ring-2 focus-visible:ring-ring aria-pressed:font-semibold aria-pressed:text-link"
                >
                  {row.label}
                </button>
              ),
            },
            ...columns,
          ]}
        />
        <TradeInspector report={report} row={selected} photos={photos} />
      </div>
    </div>
  );
}

function matrixColumns(
  view: MatrixView,
  report: ProjectReportOut,
  buckets: readonly ReportBucket[],
): StaticTableColumn<ProjectReportTrade>[] {
  const heatColumns = (
    columns: readonly {
      id: string;
      header: string;
      value: (row: ProjectReportTrade) => number;
    }[],
  ): StaticTableColumn<ProjectReportTrade>[] => {
    const max = Math.max(
      0,
      ...columns.flatMap(({ value }) => report.trades.map(value)),
    );
    return columns.map(({ id, header, value }) => ({
      id,
      header,
      numeric: true,
      footer: money(
        report.trades.reduce((total, row) => total + value(row), 0),
      ),
      cellProps: (row) => ({
        className: cn(
          "rounded-chip [print-color-adjust:exact]",
          HEAT_CLASSES[heatBucket(value(row), max)],
          // A net refund is outlined, never a paler shade of spend.
          value(row) < 0 && "ring-1 ring-border ring-inset",
        ),
      }),
      cell: (row) =>
        Math.round(value(row)) === 0 ? (
          <span className="text-muted-foreground">·</span>
        ) : (
          money(value(row))
        ),
    }));
  };
  const paid: StaticTableColumn<ProjectReportTrade> = {
    id: "net",
    header: "Paid",
    numeric: true,
    footer: money(report.net),
    cell: (row) => money(row.net),
  };
  if (view === "costType")
    return [
      ...heatColumns([
        {
          id: "materials",
          header: "Materials",
          value: (row) => row.materials,
        },
        { id: "services", header: "Services", value: (row) => row.services },
        { id: "tools", header: "Tools", value: (row) => row.tools },
      ]),
      paid,
    ];
  const { comparison } = report;
  if (view === "handsOff" && comparison) {
    const range = (id: "low" | "likely" | "high", header: string) =>
      ({
        id,
        header,
        numeric: true,
        footer: money(comparison.direct[id]),
        cell: (row) => {
          const compared = comparedRange(row, comparison);
          if (compared) return money(compared[id]);
          return (
            <span className="text-muted-foreground">
              {id === "likely" ? "Not priced" : "–"}
            </span>
          );
        },
      }) satisfies StaticTableColumn<ProjectReportTrade>;
    const gap = (row: ProjectReportTrade) => {
      const compared = comparedRange(row, comparison);
      return compared ? compared.likely - row.net : 0;
    };
    const [difference] = heatColumns([
      { id: "difference", header: "Difference", value: gap },
    ]);
    return [
      {
        ...paid,
        // Trades nobody priced are left out of both sides.
        footer: money(comparison.paid),
        cell: (row) =>
          comparedRange(row, comparison) ? (
            money(row.net)
          ) : (
            <span className="text-muted-foreground">{money(row.net)}</span>
          ),
      },
      range("low", "Low"),
      range("likely", "Likely"),
      range("high", "High"),
      ...(difference ? [difference] : []),
    ];
  }
  const sums = new Map(
    report.trades.map((row) => [
      row,
      bucketSums(buckets, report.months, row.byMonth),
    ]),
  );
  return [
    ...heatColumns([
      ...buckets.map((bucket, index) => ({
        id: bucket.key,
        header: bucket.label,
        value: (row: ProjectReportTrade) => sums.get(row)?.[index] ?? 0,
      })),
      ...(report.trades.some((row) => row.undated !== 0)
        ? [
            {
              id: "undated",
              header: "Undated",
              value: (row: ProjectReportTrade) => row.undated,
            },
          ]
        : []),
    ]),
    paid,
  ];
}

function TradeInspector({
  report,
  row,
  photos,
}: {
  report: ProjectReportOut;
  row: ProjectReportTrade;
  photos: PhotoById;
}) {
  const phases = (report.outline?.content.phases ?? []).filter(
    (phase) => row.trade !== null && phase.trades.includes(row.trade),
  );
  const people = new Set(phases.map((phase) => phase.workedBy));
  const [onlyPerson] = people;
  const [photo] = photosOf(
    photos,
    phases.flatMap((phase) => phase.imageIds),
  );
  const facts: [string, string][] = [
    ["Materials", money(row.materials)],
    ["Services", money(row.services)],
    ["Tools", money(row.tools)],
  ];
  return (
    <aside
      aria-label={`${row.label} breakdown`}
      className="flex min-w-0 flex-col gap-3 text-sm print:hidden"
    >
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h4 className="font-editorial text-xl font-medium">{row.label}</h4>
        {people.size === 1 && onlyPerson ? (
          <WorkedByLabel value={onlyPerson} />
        ) : null}
      </div>
      {photo ? (
        <Image
          src={publicImageUrl(photo)}
          alt={photo.filename}
          displayWidth={480}
          preview={false}
          fit="cover"
          className="aspect-[3/2] w-full rounded-well"
        />
      ) : null}
      <dl className="m-0">
        {[
          ["Paid", money(row.net)] as const,
          ...facts.filter(([, value]) => value !== money(0)),
          ...(row.handsOff
            ? [["Hands-off, estimated", money(row.handsOff.likely)] as const]
            : []),
        ].map(([label, value]) => (
          <div
            key={label}
            className="flex justify-between gap-3 border-t border-hairline-soft py-1.5"
          >
            <dt className="text-muted-foreground">{label}</dt>
            <dd className="font-mono tabular-nums">{value}</dd>
          </div>
        ))}
      </dl>
      {row.handsOff ? (
        <p className="text-xs text-muted-foreground">
          The estimate runs {moneyRange(row.handsOff)}.
        </p>
      ) : null}
      {row.topVendor ? (
        <p className="flex flex-wrap items-center gap-x-1.5 text-xs text-muted-foreground">
          Most went to
          <EntityRefLink
            entity="vendor"
            id={row.topVendor.id}
            name={row.topVendor.name}
          />
          {money(row.topVendor.net)}
        </p>
      ) : null}
      <Link
        to="/finance/expenses"
        search={{
          view: "table",
          project: report.projectId,
          trade: row.trade ?? FILTER_NONE,
          future: "false",
        }}
        className="text-link hover:underline print:hidden"
      >
        See the expenses
      </Link>
    </aside>
  );
}
