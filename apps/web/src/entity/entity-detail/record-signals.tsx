import { entitySchema } from "@cubby/schemas/entity";
import { displayItems } from "@cubby/schemas/entity-definitions/label-field";
import type { CompiledEntityPresentation } from "@cubby/schemas/entity-definitions/presentation-types";
import {
  onDetailSurface,
  type DetailSummarySlot,
} from "@cubby/schemas/entity-detail-summary";
import type { EntityFieldModel } from "@cubby/schemas/entity-fields";
import type {
  EntityReportOut,
  ReportRecordRow,
} from "@cubby/schemas/entity-report";
import { countLabel } from "@cubby/schemas/values/pluralize";
import {
  type QueryClient,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { cn } from "cn";
import type { ReactNode } from "react";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { detailFieldRenderersFor } from "~/entity/display/detail-field-renderers";
import { renderDetailFieldValue } from "~/entity/display/entity-display";
import { readRecordState } from "~/entity/display/list-renderers/generic-state";
import { isBrowserRoutedEntity } from "~/entity/entities";
import { WhyValue } from "~/entity/fields/explanation/why-value";
import {
  RecordNeedsYouQuestion,
  useRecordNeedsYou,
} from "~/entity/machinery/record-needs-you";
import { entityMetadata } from "~/entity/metadata";
import { getEntityWebPlugin } from "~/entity/plugin-registry";
import { entityGraph } from "~/integrations/tanstack-query/generated/domains/entityGraph.gen";
import { entityReport } from "~/integrations/tanstack-query/generated/domains/entityReport.gen";
import { useHydrated } from "~/lib/hooks/use-hydrated";
import { formatCount, formatCurrency, formatUnits } from "~/lib/number-format";
import { ChartRows } from "~/ui/data-ink/chart-card";
import { PeriodBars } from "~/ui/data-ink/spark-echarts";
import { StateMark, StageGlyph, StateBadge } from "~/ui/domain/state-badge";
import { ErrorDisplay } from "~/ui/primitives/error-display";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "~/ui/primitives/popover";
import { Skeleton } from "~/ui/primitives/skeleton";
import { Disclosure } from "~/ui/surfaces/disclosure";
import { Panel } from "~/ui/surfaces/panel";

import { readPathValue } from "../read-path";
import type { DetailRecordOf, GenericDetailEntity } from "./detail-record";
import { detailSlotsFor } from "./detail-slots";
import { SummarySlotBody } from "./detail-summary";
import { fieldRecorded, publishedValue } from "./entity-record-fields";
import {
  usePageChart,
  usePageRecords,
  usePageReport,
} from "./page/page-loads-context";
import { QualityIssueLink, useQualityAssessment } from "./record-quality";
import { connectionsPreviewOptions } from "./record-relations";
import { ReportTimeDisplay } from "./records-ledger";

type Field = EntityFieldModel["fields"][number];
type SlotOf<Kind extends DetailSummarySlot["kind"]> = Extract<
  DetailSummarySlot,
  { kind: Kind }
>;
type DeclaredSection = CompiledEntityPresentation["detail"]["sections"][number];

/** A record's glance holds at most this many cells. */
const GLANCE_CELLS = 6;

/** The glance's hairline band: one hero figure and up to two beside it. */
const GLANCE_LEAD = 3;

/** The record's declared `side.needs` items, empty when undeclared or unset. */
export function declaredNeedsOf<E extends GenericDetailEntity>(
  queryClient: QueryClient,
  entity: E,
  record: DetailRecordOf<E>,
) {
  const { detail }: CompiledEntityPresentation = entityMetadata(
    queryClient,
    entity,
  ).summary;
  const field = detail.side?.needs;
  if (field === undefined) return [];
  const fields: readonly Field[] = entityMetadata(queryClient, entity).fields
    .fields;
  const declared = fields.find((candidate) => candidate.key === field);
  const parsed = displayItems.safeParse(
    readPathValue(record, declared?.display.itemsPath ?? field),
  );
  return parsed.success ? (parsed.data ?? []) : [];
}

/**
 * What waits on the member: the declared `side.needs` items (else the record's
 * open Needs you questions), then the failing quality checks.
 */
export function useNeedsYou<E extends GenericDetailEntity>(
  entity: E,
  record: DetailRecordOf<E>,
) {
  const queryClient = useQueryClient();
  const { detail }: CompiledEntityPresentation = entityMetadata(
    queryClient,
    entity,
  ).summary;
  const declared = detail.side?.needs;
  const items = declaredNeedsOf(queryClient, entity, record);
  // Declared items carry no tone of their own; on a record whose state is a
  // failure they are what the failure left, so they take its mark.
  const itemsFailed =
    readRecordState(queryClient, entity, record)?.failed === true;
  const queue = useRecordNeedsYou(record.id, declared === undefined);
  const rows = declared === undefined ? queue.questions : [];
  const assessment = useQualityAssessment();
  const quality = assessment?.attention ?? [];
  return {
    items,
    itemsFailed,
    rows,
    quality,
    count: items.length + rows.length + quality.length,
    error: declared === undefined ? queue.error : null,
  };
}

/** Lands on a section, a band or a property group, opening what holds it. */
function useJump() {
  const navigate = useNavigate();
  return (anchor: string) =>
    void navigate({
      to: ".",
      search: true,
      hash: anchor,
      resetScroll: false,
      hashScrollIntoView: false,
    });
}

const webSections = (
  queryClient: QueryClient,
  entity: GenericDetailEntity,
): DeclaredSection[] =>
  entityMetadata(queryClient, entity).summary.detail.sections.filter(
    (section: DeclaredSection) => onDetailSurface(section, "web"),
  );

/**
 * The section that holds a glance cell's whole story: the property group of a
 * field, the relation a records cell counts (else the connection map), or the
 * slot section a report repeats. Undefined when the page draws none.
 */
function cellAnchor<E extends GenericDetailEntity>(
  queryClient: QueryClient,
  entity: E,
  record: DetailRecordOf<E>,
  slot: DetailSummarySlot,
): string | undefined {
  const sections = webSections(queryClient, entity);
  switch (slot.kind) {
    case "fields":
      if (entity === "product" && slot.fields.includes("owners"))
        return "ownership";
      if (entity === "product" && slot.fields.includes("unitPrice"))
        return sections.find(
          (section) =>
            section.kind === "relation" && section.relation === "purchases",
        )?.id;
      return (
        sections.find(
          (section) =>
            section.kind === "fields" &&
            slot.fields.some((key) => section.fields.includes(key)),
        )?.id ??
        // A fact no section names joins the first fact band.
        sections.find((section) => section.kind === "fields")?.id ??
        "record-facts"
      );
    case "records":
      return (
        sections.find(
          (section) =>
            section.kind === "relation" &&
            slot.viewKey === `relation:${section.relation}`,
        )?.id ?? "relations"
      );
    case "chart":
      return "relations";
    case "report": {
      if (slot.slot === "product.stock-summary") return "stocked-at";
      const section = sections.find(
        (candidate) =>
          candidate.kind === "slot" &&
          slot.slot === `${entity}.${candidate.id}`,
      );
      const fill = section ? detailSlotsFor(entity)?.[section.id] : undefined;
      // SAFETY: `detailSlotsFor` hands back this entity's own slots.
      return fill !== undefined && fill.applies?.(record as never) !== false
        ? section?.id
        : undefined;
    }
  }
}

function useGlanceReport(
  id: string,
  slots: SlotOf<"report">["slot"][],
  enabled = true,
) {
  const hydrated = useHydrated();
  return useQuery({
    ...entityReport.getMany.queryOptions({ id, slots }),
    enabled: enabled && hydrated && slots.length > 0,
  });
}

/** What a product.stock-summary report says: how many, and where. */
function readProductStockSummary(blocks: EntityReportOut["blocks"]) {
  let units: number | null = null;
  let isService = true;
  let places: ReportRecordRow[] = [];
  let placeCount = 0;
  for (const block of blocks) {
    if (block.kind === "stats") {
      isService = false;
      units = block.figures[0]?.value ?? null;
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
  slot: SlotOf<"report">;
  slots: SlotOf<"report">["slot"][];
  part: "figure" | "context";
}) {
  const shared = usePageReport(slot.slot);
  const query = useGlanceReport(id, slots, shared === undefined);
  const report = shared
    ? shared.report
    : query.data?.reports.find((entry) => entry.slot === slot.slot)?.report;
  const isPending = shared ? shared.isPending : query.isPending;
  const isError = shared ? shared.isError : query.isError;
  if (slot.slot === "product.sellers" && report && part === "context") {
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
  if (slot.slot === "product.stock-summary" && report) {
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
    if (stock.units != null) return formatUnits(stock.units);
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

/** Label override when a Product's stock slot only has a location path (no quantity). */
function ProductStockLabel({
  id,
  slots,
  fallback,
}: {
  id: string;
  slots: SlotOf<"report">["slot"][];
  fallback: string;
}) {
  const query = useGlanceReport(id, slots);
  const report = query.data?.reports.find(
    (entry) => entry.slot === "product.stock-summary",
  )?.report;
  if (!report) return <>{fallback}</>;
  const stock = readProductStockSummary(report.blocks);
  if (stock.units == null && !stock.isService && stock.place) {
    return <>Location</>;
  }
  return <>{fallback}</>;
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
  }[] = [...entityMetadata(queryClient, entity).connections.views];
  return views.find((view) => {
    const [route, ...others] = view.routes;
    return others.length === 0 && route?.length === 1 && route[0] === relation;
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
  if (shared === undefined)
    return { isPending: own.isPending, isError: own.isError, data: own.data };
  return {
    isPending: preview.isPending,
    isError: preview.isError,
    data: preview.data?.views.find((view) => view.viewKey === shared),
  };
}

export function RecordsFigure({
  entity,
  id,
  slot,
  part,
}: {
  entity: GenericDetailEntity;
  id: string;
  slot: SlotOf<"records">;
  part: "figure" | "context";
}) {
  const pageRecords = usePageRecords(slot.viewKey);
  const fallback = useGlanceRecords(
    entity,
    id,
    slot.viewKey,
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
  slot,
  part,
}: {
  entity: GenericDetailEntity;
  id: string;
  slot: SlotOf<"chart">;
  part: "figure" | "spark" | "context";
}) {
  const pageChart = usePageChart(slot.viewKey);
  const fallback = useGlanceSpend(
    entity,
    id,
    slot.viewKey,
    pageChart === undefined,
  );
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
        label={slot.title}
        points={months.map(({ month, cents }) => ({
          period: month,
          value: cents,
          description: month + " · " + formatCurrency(cents / 100),
        }))}
      />
    );
  return (
    <Popover>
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
          label={slot.title}
          total={total / 100}
          rows={months.map(({ month, cents }) => ({
            key: month,
            label: month,
            value: cents / 100,
            color:
              cents < 0 ? "var(--positive)" : "var(--brand-domain-finance)",
          }))}
        />
      </PopoverContent>
    </Popover>
  );
}

interface GlanceStat {
  id: string;
  label: ReactNode;
  labelText: string;
  onSelect: (() => void) | undefined;
  value: ReactNode;
  spark?: ReactNode;
  context?: ReactNode;
}

/** The value can contain its own controls, so the label owns the section jump. */
function GlanceLabel({ item }: { item: GlanceStat }) {
  return item.onSelect ? (
    <button
      type="button"
      onClick={item.onSelect}
      aria-label={item.labelText}
      className="min-w-0 rounded-sm text-left text-inherit underline decoration-dotted underline-offset-2 outline-none hover:text-link focus-visible:ring-2 focus-visible:ring-ring"
    >
      {item.label}
    </button>
  ) : (
    <span className="min-w-0">{item.label}</span>
  );
}

/**
 * One figure on the hairline band: the hero at 32px SF Mono regular, the
 * others one step down, each ruled from its neighbour by a 1px hairline.
 */
function GlanceFigure({
  item,
  hero,
}: {
  item: GlanceStat & { figure?: boolean };
  hero: boolean;
}) {
  const useHeroType = hero && item.figure !== false;
  return (
    <div
      data-glance-figure={hero ? "hero" : "secondary"}
      className={cn(
        "flex min-w-0 flex-col gap-0.5",
        !hero && "border-s border-border ps-5",
      )}
    >
      <dt className="text-xs text-muted-foreground">
        <GlanceLabel item={item} />
      </dt>
      <dd
        className={cn(
          "flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5 font-normal [overflow-wrap:anywhere] text-foreground-strong tabular-nums",
          item.figure === false
            ? "font-sans text-sm font-medium"
            : useHeroType
              ? "font-mono text-hero tracking-[-0.02em]"
              : "font-mono text-lg tracking-[-0.01em]",
        )}
      >
        <span className="min-w-0">{item.value}</span>
        {item.spark ? (
          <span className="min-w-0 self-center">{item.spark}</span>
        ) : null}
        {item.context ? (
          <span className="font-sans text-xs font-normal tracking-normal text-muted-foreground">
            {item.context}
          </span>
        ) : null}
      </dd>
    </div>
  );
}

/** A figure past the band: one hairline row of label and value. */
function GlanceRow({ item }: { item: GlanceStat }) {
  return (
    <div
      data-glance-figure="more"
      className="flex min-w-0 items-baseline gap-3 border-t border-hairline-soft py-1.5 first:border-t-0"
    >
      <dt className="w-33 shrink-0 text-sm text-muted-foreground">
        <GlanceLabel item={item} />
      </dt>
      <dd className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2 font-mono text-base font-normal text-foreground tabular-nums">
        <span className="min-w-0">{item.value}</span>
        {item.spark ? (
          <span className="min-w-0 self-center">{item.spark}</span>
        ) : null}
        {item.context ? (
          <span className="font-sans text-xs text-muted-foreground">
            {item.context}
          </span>
        ) : null}
      </dd>
    </div>
  );
}

/**
 * The glance: the record's declared `detail.summary` as one hairline band. The
 * first cell is the hero figure, up to two more sit beside it on hairline
 * rules, and the rest wait under "More metrics" so no declared figure is
 * lost. A chart cell is its total beside a spark. A cell jumps to the section
 * that holds its whole story; a report the page draws nowhere else opens in
 * place. Absent when the entity declares no summary.
 */
export function RecordGlance<E extends GenericDetailEntity>({
  entity,
  record,
}: {
  entity: E;
  record: DetailRecordOf<E>;
}) {
  const queryClient = useQueryClient();
  const jump = useJump();
  const declared: readonly DetailSummarySlot[] = entityMetadata(
    queryClient,
    entity,
  ).summary.detail.summary;
  const slots = declared
    .filter((slot) => onDetailSurface(slot, "web"))
    .slice(0, GLANCE_CELLS);
  if (slots.length === 0) return null;
  const fields: readonly Field[] = entityMetadata(queryClient, entity).fields
    .fields;
  // A structured field's domain renderer (an option label over a derived
  // JSON value) wins over the generic scalar, as it does in the facts card.
  const renderers = detailFieldRenderersFor(queryClient, entity) ?? {};
  const reportSlots = slots.flatMap((slot) =>
    slot.kind === "report" ? [slot.slot] : [],
  );
  const items = slots.flatMap(
    (slot): Array<GlanceStat & { figure?: boolean }> => {
      const anchor = cellAnchor(queryClient, entity, record, slot);
      const labelNode: ReactNode =
        slot.kind === "report" && slot.slot === "product.stock-summary" ? (
          <ProductStockLabel
            id={record.id}
            slots={reportSlots}
            fallback={slot.title}
          />
        ) : (
          slot.title
        );
      const base = {
        id: slot.id,
        label: labelNode,
        labelText: slot.title,
        onSelect: anchor === undefined ? undefined : () => jump(anchor),
      };
      switch (slot.kind) {
        case "fields": {
          const field = fields.find(
            (candidate) => candidate.key === slot.fields[0],
          );
          const render = field ? renderers[field.key] : undefined;
          if (field && !render && !fieldRecorded(entity, record, field)) {
            return [];
          }
          const rendered = render
            ? // SAFETY: `detailFieldRenderersFor` hands back this entity's own
              // renderers, each typed against the record this page received.
              render(record as never, queryClient)
            : null;
          if (rendered?.hidden) return [];
          const drawn = rendered
            ? rendered.value
            : field
              ? renderDetailFieldValue(queryClient, entity, record, field)
              : null;
          const empty =
            drawn == null || drawn === "" || drawn === "Not recorded";
          const Editor = field
            ? getEntityWebPlugin(entity)?.fieldEditors?.[field.key]
            : undefined;
          if (empty && !Editor) return [];
          const value =
            field && Editor ? (
              <Editor id={record.id} current={publishedValue(record, field)}>
                {empty ? (field.display.emptyLabel ?? "Not recorded") : drawn}
              </Editor>
            ) : (
              drawn
            );
          const isNumericFigure =
            field?.kind === "number" || field?.display.format === "currency";
          return [
            {
              ...base,
              value,
              figure: isNumericFigure,
            },
          ];
        }
        case "chart":
          return [
            {
              ...base,
              figure: true,
              value: (
                <SpendFigure
                  entity={entity}
                  id={record.id}
                  slot={slot}
                  part="figure"
                />
              ),
              spark: (
                <SpendFigure
                  entity={entity}
                  id={record.id}
                  slot={slot}
                  part="spark"
                />
              ),
              context: (
                <SpendFigure
                  entity={entity}
                  id={record.id}
                  slot={slot}
                  part="context"
                />
              ),
            },
          ];
        case "records":
          return [
            {
              ...base,
              figure: true,
              value: (
                <RecordsFigure
                  entity={entity}
                  id={record.id}
                  slot={slot}
                  part="figure"
                />
              ),
              context: (
                <RecordsFigure
                  entity={entity}
                  id={record.id}
                  slot={slot}
                  part="context"
                />
              ),
            },
          ];
        case "report": {
          const figure = (
            <ReportFigure
              id={record.id}
              slot={slot}
              slots={reportSlots}
              part="figure"
            />
          );
          return [
            {
              ...base,
              figure: true,
              value:
                anchor === undefined ? (
                  <Popover>
                    <PopoverTrigger
                      data-signal={slot.id}
                      className="rounded-sm text-left text-inherit outline-none hover:text-link focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      {figure}
                    </PopoverTrigger>
                    <PopoverContent
                      align="start"
                      className="max-h-[min(32rem,var(--available-height))] w-[min(26rem,calc(100vw-1rem))] overflow-y-auto overscroll-contain"
                    >
                      <SummarySlotBody
                        entity={entity}
                        id={record.id}
                        slot={slot}
                        reportSlots={reportSlots}
                      />
                    </PopoverContent>
                  </Popover>
                ) : (
                  figure
                ),
              context: (
                <ReportFigure
                  id={record.id}
                  slot={slot}
                  slots={reportSlots}
                  part="context"
                />
              ),
            },
          ];
        }
        default: {
          const unreachable: never = slot;
          return unreachable;
        }
      }
    },
  );
  if (items.length === 0) return null;
  const leadCount = entity === "product" ? 4 : GLANCE_LEAD;
  const lead = items.slice(0, leadCount);
  // A row of counts has no primary metric. Keep example names in the expanded view.
  const countsOnly = slots
    .slice(0, GLANCE_LEAD)
    .every((slot) => slot.kind === "records");
  const more = countsOnly ? items : items.slice(leadCount);
  return (
    <section
      aria-label="Key figures"
      data-testid="record-glance"
      className="px-3 py-3"
    >
      <dl className="flex min-w-0 flex-wrap items-end gap-x-5 gap-y-3">
        {lead.map((item, index) =>
          countsOnly ? (
            <div key={item.id} className="flex items-baseline gap-1.5 text-sm">
              <dt className="text-muted-foreground">
                <GlanceLabel item={item} />
              </dt>
              <dd className="font-mono tabular-nums">{item.value}</dd>
            </div>
          ) : (
            <GlanceFigure key={item.id} item={item} hero={index === 0} />
          ),
        )}
      </dl>
      {more.length > 0 ? (
        <Disclosure
          keepFolded
          className="mt-2"
          summary={
            <span className="text-xs font-normal text-muted-foreground">
              {countsOnly ? "Metric details" : "More metrics"}
            </span>
          }
          meta={countsOnly ? undefined : formatCount(more.length)}
        >
          <dl data-glance-more className="min-w-0">
            {more.map((item) => (
              <GlanceRow key={item.id} item={item} />
            ))}
          </dl>
        </Disclosure>
      ) : null}
    </section>
  );
}

const needsMark = (failed: boolean) =>
  failed ? (
    <StateMark kind="failed" />
  ) : (
    <StageGlyph stage="needs_you" className="size-1.5 rounded-full" />
  );

/** One open item: its number key, its mark, what waits and its action. */
function NeedsItem({
  index,
  mark,
  id,
  children,
}: {
  index: number;
  mark: ReactNode;
  id?: string;
  children: ReactNode;
}) {
  return (
    <li
      id={id}
      data-needs-item
      // The page's number keys land here when the item has no control.
      tabIndex={-1}
      className="flex min-w-0 items-center gap-1.5 rounded-sm py-0.5 outline-none focus-visible:ring-2 focus-visible:ring-ring [&_a]:text-link [&_a]:hover:underline"
    >
      {index < 9 ? (
        <span
          aria-hidden
          className="shrink-0 font-mono text-xs text-muted-foreground tabular-nums"
        >
          {index + 1}
        </span>
      ) : null}
      <span className="inline-flex w-3 shrink-0 justify-center">{mark}</span>
      <div className="flex min-w-0 flex-wrap items-center gap-x-2">
        {children}
      </div>
    </li>
  );
}

/**
 * The record's Needs you bar: one row of numbered items (the 1-9 keys reach
 * them), each with its own action or a link to its owning field or section.
 * Absent when nothing waits.
 */
export function RecordNeedsBar<E extends GenericDetailEntity>({
  entity,
  record,
}: {
  entity: E;
  record: DetailRecordOf<E>;
}) {
  const needs = useNeedsYou(entity, record);
  const assessment = useQualityAssessment();
  if (needs.count === 0 && !needs.error) return null;
  const placed = new Set(assessment?.checks ?? []);
  // A check this surface places nowhere keeps its result here, at its anchor.
  const anchorOf = (check: (typeof needs.quality)[number]) =>
    placed.has(check) ? undefined : assessment?.anchor(check);
  const queued = needs.items.length + needs.rows.length;
  const offset = queued;
  return (
    <Panel
      tone="record"
      aria-label="Needs you"
      data-record-needs
      className="record-needs"
      render={<section />}
    >
      <div className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-1">
        <span data-testid="needs-you" className="shrink-0">
          <StateBadge
            option={{ label: "Needs you", stage: "needs_you" }}
            phase="needs"
            reason={formatCount(needs.count)}
          />
        </span>
        {needs.error ? (
          <ErrorDisplay error={needs.error} title="Needs you" />
        ) : null}
        <ol className="flex min-w-0 flex-1 basis-48 flex-wrap items-center gap-x-4 gap-y-0.5">
          {needs.items.map((item, index) => {
            const target = entitySchema.safeParse(item.entity);
            return (
              <NeedsItem
                key={`${item.entity}:${item.id}:${item.title}`}
                index={index}
                mark={needsMark(needs.itemsFailed)}
              >
                {target.success &&
                item.id &&
                isBrowserRoutedEntity(target.data) ? (
                  <EntityRefLink
                    entity={target.data}
                    id={item.id}
                    name={item.title}
                    bare
                    className="min-w-0"
                  />
                ) : (
                  <span className="min-w-0">{item.title}</span>
                )}
                {item.subtitle ? (
                  <span className="min-w-0 text-xs text-muted-foreground">
                    {item.subtitle}
                  </span>
                ) : null}
                {item.trailing ? (
                  <span className="shrink-0 font-mono text-muted-foreground tabular-nums">
                    {item.trailing}
                  </span>
                ) : null}
              </NeedsItem>
            );
          })}
          {needs.rows.map((row, index) => (
            <NeedsItem
              key={row.id}
              index={needs.items.length + index}
              mark={needsMark(false)}
            >
              <RecordNeedsYouQuestion item={row} recordId={record.id} />
            </NeedsItem>
          ))}
          {needs.quality.map((check, index) => (
            <NeedsItem
              key={check.check}
              id={anchorOf(check)}
              index={offset + index}
              mark={needsMark(check.kind === "defect")}
            >
              <QualityIssueLink
                check={check}
                anchor={assessment?.anchor(check) ?? ""}
                className="min-w-0"
              />
              <span className="text-xs text-muted-foreground">
                {check.stateLabel}
              </span>
              {anchorOf(check) && assessment ? (
                <WhyValue
                  entity={assessment.entity}
                  id={assessment.id}
                  field="dataQuality"
                  label={check.label}
                  resolution={assessment.resolution}
                />
              ) : null}
            </NeedsItem>
          ))}
        </ol>
      </div>
    </Panel>
  );
}
