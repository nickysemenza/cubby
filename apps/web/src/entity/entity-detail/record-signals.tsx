import type {
  EntityReportOut,
  ReportRecordRow,
  ReportSlot,
} from "@cubby/schemas/entity-report";
import { countLabel } from "@cubby/schemas/values/pluralize";
import {
  type QueryClient,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { entityMetadata } from "~/entity/metadata";
import { entityGraph } from "~/integrations/tanstack-query/generated/domains/entityGraph.gen";
import { entityReport } from "~/integrations/tanstack-query/generated/domains/entityReport.gen";
import { useHydrated } from "~/lib/hooks/use-hydrated";
import { formatCount, formatCurrency, formatUnits } from "~/lib/number-format";
import { addSuggested, suggestedSpendText } from "~/lib/suggested-spend";
import { ChartRows } from "~/ui/data-ink/chart-card";
import { PeriodBars } from "~/ui/data-ink/spark-echarts";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "~/ui/primitives/popover";
import { Skeleton } from "~/ui/primitives/skeleton";

import type { GenericDetailEntity } from "./detail-record";
import {
  usePageChart,
  usePageRecords,
  usePageReport,
} from "./page/page-loads-context";
import { connectionsPreviewOptions } from "./record-relations";
import { ReportTimeDisplay } from "./records-ledger";
import { wholeReportBatch } from "./report-failure";

function useGlanceReport(id: string, slots: ReportSlot[], enabled = true) {
  const hydrated = useHydrated();
  return useQuery({
    ...entityReport.getMany.queryOptions({ id, slots }),
    select: wholeReportBatch,
    enabled: enabled && hydrated && slots.length > 0,
  });
}

/** What a product.stock-summary report says: how many, and where. */
function readProductStockSummary(blocks: EntityReportOut["blocks"]) {
  let units: string | null = null;
  let isService = true;
  let places: ReportRecordRow[] = [];
  let placeCount = 0;
  for (const block of blocks) {
    if (block.kind === "stats") {
      isService = false;
      const figure = block.figures[0];
      units =
        figure?.text ??
        (figure?.value == null ? null : formatUnits(figure.value));
    } else if (block.kind === "records") {
      places = block.rows;
      placeCount = block.totalCount ?? block.rows.length;
    }
  }
  return { units, place: places[0], placeCount, isService };
}

/** "Created 0 · Edited 0" under a 0 says nothing the 0 did not. */
const repeatsZero = (
  figure: string | null | undefined,
  context: string,
): boolean =>
  figure?.trim() === "0" && /0/u.test(context) && !/[1-9]/u.test(context);

export function ReportFigure({
  id,
  slot,
  slots,
  part,
}: {
  id: string;
  slot: ReportSlot;
  slots: ReportSlot[];
  part: "figure" | "context";
}) {
  const shared = usePageReport(slot);
  const query = useGlanceReport(id, slots, shared === undefined);
  const report = shared
    ? shared.report
    : query.data?.reports.find((entry) => entry.slot === slot)?.report;
  const isPending = shared ? shared.isPending : query.isPending;
  const isError = shared ? shared.isError : query.isError;
  if (slot === "product.sellers" && report && part === "context") {
    const block = report.blocks.find((item) => item.kind === "records");
    const seller = block?.rows[0];
    const order = report.blocks
      .flatMap((item) => (item.kind === "records" ? item.rows : []))
      .find((row) => row.entity === "purchase");
    if (seller?.id)
      return (
        <span className="inline-flex flex-wrap items-center gap-x-1.5">
          <EntityRefLink
            entity="vendor"
            id={seller.id}
            name={seller.title}
            displayImage={
              seller.imageUrl ? { url: seller.imageUrl } : undefined
            }
          />
          {order?.id ? (
            <EntityRefLink
              entity="purchase"
              id={order.id}
              name={order.title}
              displayImage={
                order.imageUrl ? { url: order.imageUrl } : undefined
              }
            />
          ) : null}
          {seller.time ? (
            <span>
              Last bought <ReportTimeDisplay time={seller.time} />
            </span>
          ) : null}
        </span>
      );
  }
  if (slot === "product.stock-summary" && report) {
    const stock = readProductStockSummary(report.blocks);
    const place = stock.place?.id ? (
      <span className="inline-flex flex-wrap items-baseline gap-x-1.5">
        <EntityRefLink
          entity="location"
          id={stock.place.id}
          name={stock.place.title}
          displayImage={
            stock.place.imageUrl ? { url: stock.place.imageUrl } : undefined
          }
        />
        {stock.place.lines?.[0]?.text ? (
          <span>in {stock.place.lines[0].text}</span>
        ) : null}
        {stock.placeCount > 1 ? `+${stock.placeCount - 1} more` : null}
      </span>
    ) : null;
    if (part === "context") return place;
    if (stock.isService) return "Service";
    if (stock.units !== null) return stock.units;
    return stock.placeCount > 0 ? countLabel(stock.placeCount, "place") : "0";
  }
  if (part === "context")
    return report?.context && !repeatsZero(report.figure, report.context)
      ? report.context
      : null;
  if (isPending) return <Skeleton className="h-5 w-14" />;
  if (isError && !report) return "—";
  return (
    report?.figure ??
    report?.digest ??
    (report?.blocks.length ? "View" : "None")
  );
}

/**
 * The connections view a `relation:<key>` cell repeats: the record's view of
 * the relation's kind when that relation is its only route.
 */
function sharedViewKey(
  queryClient: QueryClient,
  entity: GenericDetailEntity,
  viewKey: string,
): string | undefined {
  if (!viewKey.startsWith("relation:")) return undefined;
  const relation = viewKey.slice("relation:".length);
  const views: readonly {
    key: string;
    routes: readonly (readonly string[])[];
  }[] = entityMetadata(queryClient, entity).connections.views;
  return views.find((view) => {
    const route = view.routes[0];
    return (
      view.routes.length === 1 && route?.length === 1 && route[0] === relation
    );
  })?.key;
}

/**
 * A records cell's count and first names. A cell that repeats a connections
 * view reads the record's connections preview, the read the connection map
 * draws, so the two share one request and one count; other views read their
 * own page.
 */
function useGlanceRecords(
  entity: GenericDetailEntity,
  id: string,
  viewKey: string,
  enabled = true,
) {
  const hydrated = useHydrated();
  const shared = sharedViewKey(useQueryClient(), entity, viewKey);
  const preview = useQuery({
    ...connectionsPreviewOptions(entity, id),
    enabled: enabled && hydrated && shared !== undefined,
  });
  const own = useQuery({
    ...entityGraph.connectedRecords.queryOptions({
      source: { entityKind: entity, entityId: id },
      viewKey,
      limit: 2,
    }),
    enabled: enabled && hydrated && shared === undefined,
  });
  if (shared === undefined) return own;
  return {
    isPending: preview.isPending,
    isError: preview.isError,
    data: preview.data?.views.find((view) => view.viewKey === shared),
  };
}

export function RecordsFigure({
  entity,
  id,
  viewKey,
  part,
}: {
  entity: GenericDetailEntity;
  id: string;
  viewKey: string;
  part: "figure" | "context";
}) {
  const pageRecords = usePageRecords(viewKey);
  const fallback = useGlanceRecords(
    entity,
    id,
    viewKey,
    pageRecords === undefined,
  );
  const query = pageRecords ?? fallback;
  const total = query.data?.totalCount ?? 0;
  if (part === "figure") {
    if (query.isPending) return <Skeleton className="h-6 w-8" />;
    // No answer is not an answer of none.
    if (query.data === undefined) return "—";
    return formatCount(total);
  }
  const records = query.data?.items.slice(0, 2) ?? [];
  if (!records.length) return null;
  return (
    <span className="inline-flex flex-wrap items-center gap-1">
      {records.map(({ target }) => (
        <EntityRefLink
          key={target.entityId}
          entity={target.entityKind}
          id={target.entityId}
          name={target.label}
          displayImage={target.image}
        />
      ))}
      {total > records.length
        ? `+${formatCount(total - records.length)}`
        : null}
    </span>
  );
}

function useGlanceSpend(
  entity: GenericDetailEntity,
  id: string,
  viewKey: string,
  enabled = true,
) {
  const hydrated = useHydrated();
  return useQuery({
    ...entityGraph.monthlyExpenseSpend.queryOptions({
      source: { entityKind: entity, entityId: id },
      viewKey,
    }),
    enabled: enabled && hydrated,
  });
}

export function SpendFigure({
  entity,
  id,
  title,
  viewKey,
  part,
}: {
  entity: GenericDetailEntity;
  id: string;
  title: string;
  viewKey: string;
  part: "figure" | "spark" | "context";
}) {
  const pageChart = usePageChart(viewKey);
  const fallback = useGlanceSpend(entity, id, viewKey, pageChart === undefined);
  const spend = pageChart ?? fallback;
  const months = spend.data ?? [];
  const total = months.reduce((sum, month) => sum + month.cents, 0);
  if (part === "figure") {
    if (spend.isPending) return <Skeleton className="h-6 w-20" />;
    if (spend.isError && spend.data === undefined) return "—";
    return formatCurrency(total / 100);
  }
  if (months.length === 0) return null;
  if (part === "spark")
    return (
      <PeriodBars
        label={title}
        points={months.map(({ month, cents }) => ({
          period: month,
          value: cents,
          description: month + " · " + formatCurrency(cents / 100),
        }))}
      />
    );
  const suggestedCents = months.reduce<number | undefined>(
    (sum, month) => addSuggested(sum, month.suggestedCents),
    undefined,
  );
  const suggested = suggestedSpendText(
    suggestedCents === undefined ? null : suggestedCents / 100,
  );
  return (
    <Popover>
      {suggested ? <span className="block">{suggested}</span> : null}
      <PopoverTrigger
        className="text-link underline decoration-dotted underline-offset-2"
        aria-label="Inspect monthly spending"
      >
        {formatCurrency(total / 100 / months.length)} a month
      </PopoverTrigger>
      <PopoverContent
        align="start"
        className="max-h-[min(30rem,var(--available-height))] w-[min(23rem,calc(100vw-1rem))] overflow-y-auto"
      >
        <ChartRows
          label={title}
          total={total / 100}
          rows={months.map(({ month, cents }) => ({
            key: month,
            label: month,
            value: cents / 100,
            color:
              cents < 0 ? "var(--positive)" : "var(--brand-domain-finance)",
          }))}
        />
        {suggested ? (
          <p className="px-2.5 text-end text-xs text-muted-foreground">
            {suggested}
          </p>
        ) : null}
      </PopoverContent>
    </Popover>
  );
}
