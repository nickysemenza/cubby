import { countLabel } from "@cubby/schemas/values/pluralize";
import type { WorkReceiptItem } from "@cubby/schemas/work-receipts";
import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { workQueue } from "~/integrations/tanstack-query/generated/domains/workQueue.gen";
import { formatInstant } from "~/lib/date-format";
import { useHydrated } from "~/lib/hooks/use-hydrated";
import { formatCompactAiCost, formatCurrency } from "~/lib/number-format";
import {
  StaticTable,
  type StaticTableColumn,
} from "~/ui/data-ink/table/static-table";
import { QueryError } from "~/ui/primitives/error-display";
import { Skeleton } from "~/ui/primitives/skeleton";

export function formatReceiptUsd(value: number): string {
  if (value > 0 && Math.abs(value) < 0.01) {
    return formatCompactAiCost(value);
  }
  return formatCurrency(value, 2, { fixedCents: true });
}

export function formatReceiptCostText(item: WorkReceiptItem): string {
  switch (item.costKind) {
    case "plan":
      return "Included in plan";
    case "not_reported":
      return "Cost not reported";
    case "none":
      return "No AI calls";
    case "known":
      return formatReceiptUsd(item.knownCost);
  }
}

export function formatReceiptDuration(durationMs: number | null): string {
  if (durationMs === null) return "Running";
  const seconds = Math.round(durationMs / 1000);
  if (seconds < 1) return "<1s";
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const remSeconds = seconds % 60;
  if (minutes < 60)
    return remSeconds > 0 ? `${minutes}m ${remSeconds}s` : `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const remMinutes = minutes % 60;
  return remMinutes > 0 ? `${hours}h ${remMinutes}m` : `${hours}h`;
}

function receiptCallsMeta(item: WorkReceiptItem): string | null {
  if (item.aiCalls === 0 && item.retries === 0) return null;
  const parts = [
    item.aiCalls > 0 ? countLabel(item.aiCalls, "call") : null,
    item.retries > 0 ? countLabel(item.retries, "retry") : null,
  ].filter(Boolean);
  return parts.join(" · ");
}

function buildReceiptColumns(
  knownCost: number,
): readonly StaticTableColumn<WorkReceiptItem>[] {
  return [
    {
      id: "receipt",
      header: "Receipt",
      headClassName: "px-3",
      cellClassName: "h-auto px-3 py-2 align-top whitespace-normal",
      footerClassName: "px-3 py-2.5 text-xs font-medium text-foreground-strong",
      footer: "Known cost, each receipt once",
      cell: (item) => {
        const meta = receiptCallsMeta(item);
        return (
          <div className="grid gap-0.5">
            <EntityRefLink entity="run" id={item.runId} name={item.title} />
            <span className="text-xs text-muted-foreground">
              <time dateTime={item.startedAt}>
                {formatInstant(item.startedAt, "monthDayTime")}
              </time>
              {meta ? ` · ${meta}` : ""}
            </span>
          </div>
        );
      },
    },
    {
      id: "whatHappened",
      header: "What happened",
      headClassName: "px-3",
      cellClassName:
        "h-auto min-w-48 px-3 py-2 align-top text-xs whitespace-normal text-foreground",
      cell: (item) => item.whatHappened,
    },
    {
      id: "helped",
      header: "Helped",
      headClassName: "px-3",
      cellClassName: "h-auto px-3 py-2 align-top whitespace-normal",
      cell: (item) =>
        item.helped.length > 0 ? (
          <div className="flex flex-wrap gap-1.5">
            {item.helped.map((record) => (
              <EntityRefLink
                key={`${record.entity}:${record.id}`}
                entity={record.entity}
                id={record.id}
                name={record.name}
              />
            ))}
          </div>
        ) : (
          <span className="text-xs text-muted-foreground">—</span>
        ),
    },
    {
      id: "time",
      header: "Time",
      numeric: true,
      headClassName: "px-3",
      cellClassName: "h-auto px-3 py-2 align-top text-xs",
      cell: (item) => formatReceiptDuration(item.durationMs),
    },
    {
      id: "cost",
      header: "Cost",
      numeric: true,
      headClassName: "px-3",
      cellClassName: "h-auto px-3 py-2 align-top text-xs",
      footerClassName: "px-3 py-2.5 font-semibold",
      footer: formatReceiptUsd(knownCost),
      cell: (item) => formatReceiptCostText(item),
    },
  ];
}

export function WorkReceipts() {
  const enabled = useHydrated();
  const query = useQuery({
    ...workQueue.receipts.queryOptions({}),
    enabled,
  });

  const knownCost = query.data?.summary.knownCost ?? 0;
  const columns = useMemo(() => buildReceiptColumns(knownCost), [knownCost]);

  if (query.isError) {
    return <QueryError query={query} title="Receipts" />;
  }
  if (!query.data) {
    return (
      <div className="grid gap-2 py-4">
        <output className="sr-only">Reading receipts</output>
        <Skeleton className="h-8 w-full" />
        <Skeleton className="h-8 w-full" />
        <Skeleton className="h-8 w-full" />
      </div>
    );
  }

  const { summary, items } = query.data;
  const extras = [
    summary.includedInPlanCount > 0
      ? `${summary.includedInPlanCount} included in plan`
      : null,
    summary.notReportedCount > 0
      ? `${summary.notReportedCount} not reported`
      : null,
  ].filter(Boolean);

  return (
    <section aria-label="Receipts" className="grid min-w-0 gap-3 py-3">
      {items.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          No receipts yet. Cubby records a receipt here each time a Run does
          work you can open.
        </p>
      ) : (
        <>
          <div className="grid gap-1">
            <p className="text-sm text-foreground">
              <strong className="font-mono font-semibold tabular-nums">
                {formatReceiptUsd(summary.knownCost)}
              </strong>{" "}
              known across {countLabel(summary.receiptCount, "receipt")}
              {extras.length > 0 ? `, plus ${extras.join(", ")}` : ""}.
            </p>
            <p className="max-w-[72ch] text-xs text-muted-foreground">
              {summary.totalRecordUses > 0 &&
              summary.naiveDoubleCountedCost > summary.knownCost
                ? `These ${summary.receiptCount} receipts appear on ${countLabel(summary.totalRecordUses, "record page")}. Adding up every page would give ${formatReceiptUsd(summary.naiveDoubleCountedCost)}, so the total counts each receipt once. Database time isn’t split between records.`
                : "Shared receipts count once in the household total. Database time isn’t split between records."}
            </p>
          </div>
          <StaticTable
            rows={items}
            rowKey={(item) => item.runId}
            columns={columns}
            containerClassName="rounded-well border border-hairline-soft bg-sheet"
            rowClassName="align-top"
          />
        </>
      )}
    </section>
  );
}
