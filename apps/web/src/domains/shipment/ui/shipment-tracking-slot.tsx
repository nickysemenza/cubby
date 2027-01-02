import type { ReportRecordRow } from "@cubby/schemas/entity-report";
import { fieldValueOf } from "@cubby/schemas/field-envelope";
import { SHIPMENT_STATUS_LABELS } from "@cubby/schemas/shipment-fields";
import { SHARED_COPY } from "@cubby/schemas/values/shared-copy";
import { cn } from "cn";

import { ReceiveArrival } from "~/domains/home/ui/arriving";
import { useHouseholdPulse } from "~/domains/home/ui/household-pulse";
import { EventSources } from "~/entity/components/event-sources";
import type { DetailRecordOf } from "~/entity/entity-detail/detail-record";
import {
  type CustomSectionPlace,
  useReportSectionLoad,
} from "~/entity/entity-detail/detail-slots";
import { PageNotice } from "~/entity/entity-detail/page/page-notice";
import { useRecordReport } from "~/entity/entity-detail/page/record-report";
import {
  RecordsBlockView,
  type RecordsBlock,
} from "~/entity/entity-detail/records-block";
import {
  ledgerDay,
  RecordLedger,
  rowCalendarDay,
} from "~/entity/entity-detail/records-ledger";
import { useReportCommands } from "~/entity/entity-detail/report-commands";
import { ReportBlocks } from "~/entity/entity-detail/report-slot";
import { formatCalendarDay } from "~/lib/date-format";
import { relativeDay } from "~/lib/date-span";
import { useDisplayNow } from "~/lib/hooks/use-display-now";
import { householdLocalDate } from "~/lib/household-date";
import { CopyableShortcode } from "~/ui/data-ink/copyable-shortcode";
import type { RecordDotEmphasis } from "~/ui/domain/record-list";
import { CheckIcon } from "~/ui/icons/check.gen";
import { WarningIcon } from "~/ui/icons/warning.gen";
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

/** The newest scan's first evidence line is its normalized city or facility. */
function latestScanLocation(row: ReportRecordRow | undefined): string | null {
  const line = row?.lines?.find(
    (entry) =>
      !entry.ref && !entry.url && entry.text !== "Notification received",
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

type StepState = "done" | "active" | "warning" | "error" | "todo";

const STEP_STATE_LABEL: Record<StepState, string> = {
  done: "completed",
  active: "current",
  warning: "delayed",
  error: "exception",
  todo: "upcoming",
};

function TransitStepGlyph({ state }: { state: StepState }) {
  if (state === "done") {
    return (
      <CheckIcon
        aria-hidden="true"
        className="size-2.5 shrink-0 text-positive"
      />
    );
  }
  if (state === "active") {
    return (
      <span
        aria-hidden="true"
        className="size-1.5 shrink-0 rounded-full bg-info"
      />
    );
  }
  if (state === "warning" || state === "error") {
    return (
      <WarningIcon
        aria-hidden="true"
        className={cn(
          "size-2.5 shrink-0",
          state === "warning" ? "text-warning-ink" : "text-destructive",
        )}
      />
    );
  }
  return (
    <span
      aria-hidden="true"
      className="size-1.5 shrink-0 rounded-full border border-muted-foreground"
    />
  );
}

function resolveStepState(
  status: DeliveryStatus,
  meta: { stepIndex: number; isError?: boolean },
  index: number,
): StepState {
  if (meta.isError && index === meta.stepIndex) {
    return status === "exception" ? "error" : "warning";
  }
  if (index < meta.stepIndex || (status === "delivered" && index === 3)) {
    return "done";
  }
  return index === meta.stepIndex ? "active" : "todo";
}

function TransitProgressStep({
  label,
  state,
}: {
  label: string;
  state: StepState;
}) {
  return (
    <li className="flex min-w-0 flex-col gap-1">
      <span
        aria-hidden="true"
        className={cn(
          "h-1 rounded-xs transition-colors",
          state === "done" && "bg-positive",
          state === "active" && "bg-info",
          state === "warning" && "bg-warning",
          state === "error" && "bg-destructive",
          state === "todo" &&
            "border border-dashed border-hairline-strong bg-transparent",
        )}
      />
      <span
        className={cn(
          "inline-flex min-w-0 items-center gap-1 text-2xs/3.5",
          state === "done" && "font-medium text-foreground",
          state === "active" && "font-semibold text-foreground-strong",
          state === "warning" && "font-medium text-warning-ink",
          state === "error" && "font-medium text-destructive",
          state === "todo" && "text-muted-foreground",
        )}
      >
        <TransitStepGlyph state={state} />
        <span className="truncate">{label}</span>
        <span className="sr-only"> ({STEP_STATE_LABEL[state]})</span>
      </span>
    </li>
  );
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
      {steps.map((label, index) => (
        <TransitProgressStep
          key={label}
          label={label}
          state={resolveStepState(status, meta, index)}
        />
      ))}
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
      <Alert variant="warning">
        <AlertTitle>{SHARED_COPY.receiving.deliveredNotPutAway}</AlertTitle>
        <AlertDescription>
          <ReceiveArrival receivable={arrival.receivable} />
        </AlertDescription>
      </Alert>
    </PageNotice>
  );
}

function ConflictStrip({ row }: { row: ReportRecordRow }) {
  return (
    <Alert variant="warning">
      <AlertTitle>Another estimate says {row.title}</AlertTitle>
      {row.sources?.length ? (
        <AlertDescription>
          <EventSources sources={row.sources} />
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
  const status = parseDeliveryStatus(deliveryStatus);
  const meta = status ? STATUS_META[status] : null;
  const label = status ? SHIPMENT_STATUS_LABELS[status] : null;
  const primaryEstimate = estimatesBlock?.rows[0];
  const conflicts = estimatesBlock?.rows.slice(1) ?? [];

  // The tracking timeline is restricted to actual observations. The generic
  // event summary also includes forecasts, so never use it for a scan date.
  const latestDay = latestScan ? rowCalendarDay(latestScan) : null;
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
      : expectedDeliveryDate
        ? formatDayLabel(expectedDeliveryDate)
        : (primaryEstimate?.title ?? expectedDeliveryWindow);
    if (status === "exception" || status === "delayed") {
      const statusLabel = SHIPMENT_STATUS_LABELS[status];
      return estimateLabel
        ? `${statusLabel} · was ${estimateLabel}`
        : statusLabel;
    }
    if (estimateLabel) return `Est. ${estimateLabel}`;
    return label ?? "Tracking";
  })();

  const distance =
    status === "delivered"
      ? latestDay
        ? relativeDay(latestDay, today, "words")
        : null
      : expectedDeliveryDate
        ? relativeDay(expectedDeliveryDate, today, "words")
        : null;

  const location = latestScanLocation(latestScan);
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
    latestDay && status !== "delivered"
      ? {
          key: "scan",
          node: <span>Last tracking event {formatDayLabel(latestDay)}</span>,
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
  const report = useRecordReport("shipment.tracking", record.id);
  const { blocks } = report;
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
    report.loaded &&
    !report.error &&
    !deliveryStatus &&
    !expectedDeliveryWindow &&
    !record.trackingNumber &&
    blocks.every(
      (block) =>
        (block.kind === "records" || block.kind === "table") &&
        block.rows.length === 0,
    );
  useReportSectionLoad(
    place,
    report.isPending
      ? { state: "pending" }
      : !report.loaded
        ? { state: "error", error: report.error, retry: report.refetch }
        : {
            state: isEmpty ? "empty" : "ready",
            error: report.error ?? undefined,
            retry: report.error ? report.refetch : undefined,
          },
  );

  const status = parseDeliveryStatus(deliveryStatus);

  if (report.isPending) {
    return <LoadingLine label="Loading tracking…" />;
  }
  // The section's frame shows the failure and its Retry.
  if (!report.loaded) return null;

  return (
    <Stack gap="sm" className="min-w-0">
      <ShipmentStatusHeader
        record={record}
        estimatesBlock={estimatesBlock}
        latestScan={timelineBlock?.rows.find(
          (row) => rowCalendarDay(row) !== null,
        )}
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
