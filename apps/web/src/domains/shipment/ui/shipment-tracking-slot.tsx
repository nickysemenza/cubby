import type {
  ReportBlock,
  ReportRecordRow,
} from "@cubby/schemas/entity-report";
import { fieldValueOf } from "@cubby/schemas/field-envelope";
import { SHIPMENT_STATUS_LABELS } from "@cubby/schemas/shipment-fields";
import { useInfiniteQuery } from "@tanstack/react-query";
import { cn } from "cn";

import { ReceiveArrival } from "~/domains/home/ui/arriving";
import { useHouseholdPulse } from "~/domains/home/ui/household-pulse";
import type { DetailRecordOf } from "~/entity/entity-detail/detail-record";
import {
  type CustomSectionPlace,
  useReportSectionLoad,
} from "~/entity/entity-detail/detail-slots";
import { PageNotice } from "~/entity/entity-detail/page/page-notice";
import {
  RecordsBlockView,
  type RecordsBlock,
} from "~/entity/entity-detail/records-block";
import {
  ledgerDay,
  RecordLedger,
  ReportRefLink,
  rowCalendarDay,
} from "~/entity/entity-detail/records-ledger";
import { useReportCommands } from "~/entity/entity-detail/report-commands";
import { ReportBlocks } from "~/entity/entity-detail/report-slot";
import { cursorQueryOptions } from "~/integrations/tanstack-query/cursor-query-options";
import { entityReport } from "~/integrations/tanstack-query/generated/domains/entityReport.gen";
import { formatCalendarDay } from "~/lib/date-format";
import { relativeDay } from "~/lib/date-span";
import { useDisplayNow } from "~/lib/hooks/use-display-now";
import { householdLocalDate } from "~/lib/household-date";
import { CopyableShortcode } from "~/ui/data-ink/copyable-shortcode";
import type { RecordDotEmphasis } from "~/ui/domain/record-list";
import { Alert, AlertDescription, AlertTitle } from "~/ui/primitives/alert";
import { Badge, type BadgeVariant } from "~/ui/primitives/badge";
import { Description } from "~/ui/primitives/description";
import { LoadingLine } from "~/ui/primitives/loading-line";
import { Stack } from "~/ui/surfaces/stack";

type DeliveryStatus =
  | "pending"
  | "in_transit"
  | "out_for_delivery"
  | "delayed"
  | "exception"
  | "delivered";

const STATUS_META: Record<
  DeliveryStatus,
  { variant: BadgeVariant; stepIndex: number; isError?: boolean }
> = {
  pending: { variant: "secondary", stepIndex: 0 },
  in_transit: { variant: "info", stepIndex: 2 },
  out_for_delivery: {
    variant: "info",
    stepIndex: 2,
  },
  delayed: {
    variant: "warning",
    stepIndex: 2,
    isError: true,
  },
  exception: {
    variant: "destructive",
    stepIndex: 2,
    isError: true,
  },
  delivered: { variant: "positive", stepIndex: 3 },
};

function parseDeliveryStatus(
  value: string | null | undefined,
): DeliveryStatus | null {
  if (!value) return null;
  if (Object.hasOwn(STATUS_META, value)) return value as DeliveryStatus;
  return null;
}

/** Extract the quiet relative freshness ("36 minutes ago") from an estimate's "Last seen … · <rel>" line. */
function estimateFreshness(row: ReportRecordRow | undefined): string | null {
  const seen = row?.lines?.find((line) => line.text.startsWith("Last seen "));
  if (!seen) return null;
  const parts = seen.text.split(" · ");
  const relative = parts.at(-1)?.trim();
  return relative && relative !== seen.text ? `Checked ${relative}` : null;
}

/** First non-reference muted text line on the newest scan is its normalized city/facility location. */
function latestScanLocation(row: ReportRecordRow | undefined): string | null {
  const line = row?.lines?.find(
    (entry) =>
      !entry.ref &&
      !entry.url &&
      entry.text !== "Notification received" &&
      !entry.text.startsWith("Parcel ·") &&
      !entry.text.startsWith("SMS "),
  );
  return line?.text ?? null;
}

const MILESTONE_PATTERN =
  /\b(customs|acceptance|out for delivery|delivered|carrier possession)\b/i;

function shipmentDotEmphasis(
  deliveryStatus: DeliveryStatus | null,
): (row: ReportRecordRow, index: number) => RecordDotEmphasis | undefined {
  return (row, index) => {
    if (row.state?.kind === "failed" || row.state?.kind === "warning")
      return undefined;
    if (index === 0) {
      return deliveryStatus === "delivered" ? undefined : "current";
    }
    if ((row.badges?.length ?? 0) > 0 || MILESTONE_PATTERN.test(row.title)) {
      return "milestone";
    }
    return "routine";
  };
}

/** Four-step Orchard progress strip: Label → Accepted → In transit → Delivered. */
function TransitProgressBar({ status }: { status: DeliveryStatus }) {
  const meta = STATUS_META[status];
  const steps = [
    "Label",
    "Accepted",
    status === "out_for_delivery"
      ? SHIPMENT_STATUS_LABELS.out_for_delivery
      : SHIPMENT_STATUS_LABELS.in_transit,
    SHIPMENT_STATUS_LABELS.delivered,
  ] as const;

  return (
    <ol
      className="grid grid-cols-4 gap-1"
      aria-label={`Delivery progress: ${SHIPMENT_STATUS_LABELS[status]}`}
    >
      {steps.map((label, index) => {
        const state =
          meta.isError && index === meta.stepIndex
            ? status === "exception"
              ? "error"
              : "warning"
            : index < meta.stepIndex || (status === "delivered" && index === 3)
              ? "done"
              : index === meta.stepIndex
                ? "active"
                : "todo";
        return (
          <li key={label} className="flex min-w-0 flex-col gap-1">
            <span
              className={cn(
                "h-1 rounded-xs transition-colors",
                state === "done" && "bg-positive",
                state === "active" && "bg-info",
                state === "warning" && "bg-warning",
                state === "error" && "bg-destructive",
                state === "todo" && "bg-fill-2",
              )}
            />
            <span
              className={cn(
                "truncate text-2xs/3.5",
                state === "active" && "font-medium text-foreground",
                state === "warning" && "font-medium text-warning-ink",
                state === "error" && "font-medium text-destructive",
                (state === "done" || state === "todo") &&
                  "text-muted-foreground",
              )}
            >
              {label}
            </span>
          </li>
        );
      })}
    </ol>
  );
}

/**
 * A delivered box's "Receive into Inventory", read from the same Pulse arrival the Today card
 * shows: the stock-tracked lines in this Shipment not yet on a shelf, received one at a time.
 */
function ShipmentReceive({ shipment }: { shipment: string }) {
  const pulse = useHouseholdPulse();
  const arrival = pulse.data?.data?.arriving.find(
    (entry) => entry.shipmentShortcode === shipment,
  );
  if (!arrival?.convergence.delivered || arrival.receivable.length === 0)
    return null;
  return (
    <PageNotice>
      <Alert variant="success">
        <AlertTitle>Delivered, not put away yet</AlertTitle>
        <AlertDescription>
          <ReceiveArrival receivable={arrival.receivable} />
        </AlertDescription>
      </Alert>
    </PageNotice>
  );
}

function ConflictStrip({ row }: { row: ReportRecordRow }) {
  const sourceRef = row.lines?.find((line) => line.ref)?.ref;
  const sourceLine = row.lines?.find(
    (line) => !line.text.startsWith("Last seen "),
  );
  return (
    <Alert variant="warning">
      <AlertTitle>Another estimate says {row.title}</AlertTitle>
      {sourceLine ? (
        <AlertDescription>
          {sourceRef ? (
            <ReportRefLink reference={sourceRef} text={sourceLine.text} />
          ) : (
            sourceLine.text
          )}
        </AlertDescription>
      ) : null}
    </Alert>
  );
}

function ShipmentStatusHeader({
  record,
  estimatesBlock,
  latestScan,
}: {
  record: DetailRecordOf<"shipment">;
  estimatesBlock: RecordsBlock | undefined;
  latestScan: ReportRecordRow | undefined;
}) {
  // oxlint-disable-next-line react/purity -- server and pre-subscription fallback until the shared display clock ticks
  const now = useDisplayNow() ?? Date.now();
  const today = householdLocalDate(new Date(now));
  const currentYear = today.slice(0, 4);
  const deliveryStatus = fieldValueOf(record.fields.deliveryStatus) ?? null;
  const expectedDeliveryDate =
    fieldValueOf(record.fields.expectedDeliveryDate) ?? null;
  const expectedDeliveryWindow =
    fieldValueOf(record.fields.expectedDeliveryWindow) ?? null;
  const lastEventDate = fieldValueOf(record.fields.lastEventDate) ?? null;
  const status = parseDeliveryStatus(deliveryStatus);
  const meta = status ? STATUS_META[status] : null;
  const label = status ? SHIPMENT_STATUS_LABELS[status] : null;
  const primaryEstimate = estimatesBlock?.rows[0];
  const conflicts = estimatesBlock?.rows.slice(1) ?? [];

  const etaDay = expectedDeliveryDate;
  const latestDay = latestScan ? rowCalendarDay(latestScan) : lastEventDate;
  const formatDayLabel = (day: string) =>
    formatCalendarDay(
      day,
      day.startsWith(currentYear) ? "weekdayMonthDay" : "dateShort",
    );

  const headline = (() => {
    if (status === "delivered") {
      return latestDay ? `Delivered ${formatDayLabel(latestDay)}` : "Delivered";
    }
    const estimateLabel = primaryEstimate?.title.includes("–")
      ? primaryEstimate.title
      : etaDay
        ? formatDayLabel(etaDay)
        : (primaryEstimate?.title ?? expectedDeliveryWindow);
    if (status === "exception" || status === "delayed") {
      return estimateLabel
        ? `${label ?? SHIPMENT_STATUS_LABELS.delayed} · was ${estimateLabel}`
        : (label ?? SHIPMENT_STATUS_LABELS.delayed);
    }
    if (estimateLabel) return `Est. ${estimateLabel}`;
    return label ?? "Tracking";
  })();

  const distance =
    status === "delivered"
      ? latestDay
        ? relativeDay(latestDay, today, "words")
        : null
      : etaDay
        ? relativeDay(etaDay, today, "words")
        : null;

  const location = latestScanLocation(latestScan);
  const freshness = estimateFreshness(primaryEstimate);
  const metaItems = [
    location ? { key: "loc", node: <span>{location}</span> } : null,
    record.trackingNumber
      ? {
          key: "tracking",
          node: (
            <CopyableShortcode
              code={record.trackingNumber}
              title="Copy tracking number"
              className="text-2xs text-muted-foreground"
            />
          ),
        }
      : null,
    freshness
      ? {
          key: "freshness",
          node: <span className="text-muted-foreground">{freshness}</span>,
        }
      : null,
  ].filter((item): item is NonNullable<typeof item> => item !== null);

  return (
    <div className="flex flex-col gap-2.5 border-b border-border pb-3.5">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
          <span className="text-base/snug font-semibold tracking-tight text-foreground tabular-nums">
            {headline}
          </span>
          {distance ? (
            <span className="text-xs text-muted-foreground">{distance}</span>
          ) : null}
        </div>
        {meta && label && !headline.startsWith(label) ? (
          <Badge variant={meta.variant}>{label}</Badge>
        ) : null}
      </div>

      {status ? <TransitProgressBar status={status} /> : null}

      {metaItems.length > 0 ? (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-foreground-secondary">
          {metaItems.map((item) => (
            <span key={item.key} className="inline-flex min-w-0 items-center">
              {item.node}
            </span>
          ))}
        </div>
      ) : null}

      {conflicts.map((conflict) => (
        <ConflictStrip key={conflict.key ?? conflict.title} row={conflict} />
      ))}

      <ShipmentReceive shipment={record.id} />
    </div>
  );
}

/** Merge paged report blocks using the same convention as `EntityReportSlot`. */
function mergeShipmentReportPages(
  pages: ReadonlyArray<{ blocks: readonly ReportBlock[] }>,
): ReportBlock[] {
  const merged: ReportBlock[] = (pages[0]?.blocks ?? []).map((block) =>
    block.kind === "records" ? { ...block } : block,
  );
  for (const page of pages.slice(1)) {
    for (const block of page.blocks) {
      if (block.kind !== "records") continue;
      const earlier = merged.find(
        (candidate): candidate is RecordsBlock =>
          candidate.kind === "records" && candidate.title === block.title,
      );
      if (earlier) earlier.rows = [...earlier.rows, ...block.rows];
      else merged.push({ ...block });
    }
  }
  return merged;
}

/**
 * The Shipment's Transit Spine tracking workspace: arrival & progress band,
 * newest-first day-grouped scan timeline, and collapsed mail digests / raw observations.
 */
export function ShipmentTrackingSlot({
  record,
  place,
}: {
  record: DetailRecordOf<"shipment">;
  place: CustomSectionPlace;
}) {
  const commands = useReportCommands();
  const query = useInfiniteQuery(
    cursorQueryOptions(entityReport.get, {
      slot: "shipment.tracking",
      scope: { kind: "record", id: record.id },
    }),
  );

  const blocks = mergeShipmentReportPages(query.data?.pages ?? []);
  const estimatesBlock = blocks.find(
    (block): block is RecordsBlock =>
      block.kind === "records" && block.title === "Delivery estimates",
  );
  const timelineBlock = blocks.find(
    (block): block is RecordsBlock =>
      block.kind === "records" && block.presentation === "timeline",
  );
  const disclosureBlocks = blocks.filter(
    (block): block is RecordsBlock =>
      block.kind === "records" &&
      Boolean(block.disclosureLabel) &&
      block.rows.length > 0,
  );
  const extraBlocks = blocks.filter(
    (block) =>
      block !== estimatesBlock &&
      block !== timelineBlock &&
      !(block.kind === "records" && block.disclosureLabel),
  );

  const deliveryStatus = fieldValueOf(record.fields.deliveryStatus) ?? null;
  const expectedDeliveryWindow =
    fieldValueOf(record.fields.expectedDeliveryWindow) ?? null;
  const isEmpty =
    query.isSuccess &&
    !query.isError &&
    !deliveryStatus &&
    !expectedDeliveryWindow &&
    !record.trackingNumber &&
    blocks.every(
      (block) =>
        (block.kind === "records" || block.kind === "table") &&
        block.rows.length === 0,
    );
  const retry = () => void query.refetch();
  useReportSectionLoad(
    place,
    query.isPending
      ? { state: "pending" }
      : query.data === undefined
        ? { state: "error", error: query.error, retry }
        : {
            state: isEmpty ? "empty" : "ready",
            error: query.error ?? undefined,
            retry: query.isError ? retry : undefined,
          },
  );

  const status = parseDeliveryStatus(deliveryStatus);

  if (query.isPending) {
    return <LoadingLine label="Loading tracking…" />;
  }
  // The section's frame shows the failure and its Retry.
  if (query.data === undefined) return null;

  return (
    <Stack gap="sm" className="min-w-0">
      <ShipmentStatusHeader
        record={record}
        estimatesBlock={estimatesBlock}
        latestScan={timelineBlock?.rows[0]}
      />

      {timelineBlock ? (
        timelineBlock.rows.length === 0 ? (
          <Description>{timelineBlock.empty}</Description>
        ) : (
          <RecordLedger
            rows={timelineBlock.rows}
            timeline
            dayHeading
            emphasisFor={shipmentDotEmphasis(status)}
            context={{
              commands,
              day: ledgerDay(timelineBlock.rows),
              marks: true,
              large: false,
              choices: null,
              choicesLocked: false,
              record,
              detailRows: undefined,
            }}
          />
        )
      ) : null}

      {extraBlocks.length > 0 ? (
        <ReportBlocks
          slot="shipment.tracking"
          blocks={extraBlocks}
          record={record}
          entity="shipment"
        />
      ) : null}

      {disclosureBlocks.length > 0 ? (
        <div className="flex flex-col gap-1 border-t border-border pt-2">
          {disclosureBlocks.map((block) => (
            <RecordsBlockView
              key={block.disclosureLabel}
              block={block}
              record={record}
              entity="shipment"
            />
          ))}
        </div>
      ) : null}
    </Stack>
  );
}
