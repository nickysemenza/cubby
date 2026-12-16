import type {
  ReportBlock,
  ReportRecordRow,
  ReportTime,
} from "@cubby/schemas/entity-report";
import {
  datedShipmentEventTime,
  type ShipmentObservationInput,
} from "@cubby/schemas/shipment-evidence";
import { inArray } from "drizzle-orm";

import { readShipmentTimeline } from "~/domains/shipment/server/repo/timeline";
import { formatCalendarDay, formatTimestamp } from "~/lib/date-format";
import { householdLocalDate } from "~/lib/household-date";
import { senderAddress } from "~/lib/vendor/domains";
import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { email } from "~/server/db/schema";

import { type EtaCandidate, resolveDeliveryEstimate } from "./delivery-state";
import { formatDeliveryEstimateBounds } from "./estimate";

type Timeline = Awaited<ReturnType<typeof readShipmentTimeline>>;
type Observation = Timeline["observations"][number];

const forecastDetail = (event: ShipmentObservationInput) =>
  event.timeBasis === "estimate"
    ? formatDeliveryEstimateBounds(event.estimateBounds)
    : null;

const eventLabels = {
  label_created: "Label created",
  vendor_shipped: "Seller reported shipped",
  carrier_possession: "Carrier possession",
  in_transit: "In transit",
  out_for_delivery: "Out for delivery",
  delivery_attempt: "Delivery attempted",
  delayed: "Delayed",
  delivered: "Delivered",
  exception: "Exception",
  returned: "Returned",
  cancelled: "Cancelled",
  unknown: "Unknown",
} satisfies Record<ShipmentObservationInput["kind"], string>;

const observationLabel = (event: ShipmentObservationInput) =>
  event.timeBasis === "estimate"
    ? event.kind === "delivered"
      ? "Estimated delivery"
      : `Estimated: ${eventLabels[event.kind].toLowerCase()}`
    : eventLabels[event.kind];

const eventTime = (
  event: ShipmentObservationInput,
  receiptAt?: string,
): ReportTime =>
  event.time.kind === "unknown"
    ? { kind: "unknown", ...(receiptAt ? { receiptAt } : {}) }
    : event.time;

const sourceLines = (
  rows: Observation[],
): NonNullable<ReportRecordRow["lines"]> => {
  const lines = new Map<
    string,
    NonNullable<ReportRecordRow["lines"]>[number]
  >();
  for (const { source, sourceCaptureId } of rows) {
    if (source.kind === "email")
      lines.set(source.emailId, {
        text: source.emailId,
        ref: { entity: "email", id: source.emailId },
      });
    else if (source.kind === "shop_order")
      lines.set(source.shopOrderId, {
        text: "Shop order",
        ref: { entity: "shopOrder", id: source.shopOrderId },
      });
    else if (source.kind === "tracking_page")
      lines.set(source.url, { text: "Carrier tracking", url: source.url });
    else if (source.kind === "carrier_api")
      lines.set(`${source.provider}:${source.trackingNumber}`, {
        text: `Parcel · ${source.carrierCode} ${source.trackingNumber}`,
      });
    else if (source.kind === "sms_message")
      lines.set(sourceCaptureId, {
        text: `SMS message from ${source.sender}`,
      });
    else
      lines.set(sourceCaptureId, {
        text: `SMS from ${source.sender} · ${source.fileName}`,
      });
  }
  return [...lines.values()];
};

function estimateSourceKey(
  source: Observation["source"],
  emailSenders: ReadonlyMap<string, string | null>,
) {
  switch (source.kind) {
    case "carrier_api":
      return `${source.provider}:${source.carrierCode}:${source.trackingNumber}`;
    case "tracking_page":
      return source.url;
    case "shop_order":
      return source.shopOrderId;
    case "sms_export":
    case "sms_message":
      return `sms:${source.sender}`;
    case "email":
      return `email:${emailSenders.get(source.emailId) ?? source.emailId}`;
  }
}

function currentDeliveryForecasts(
  observations: readonly Observation[],
  emailSenders: ReadonlyMap<string, string | null>,
) {
  const active = observations.filter((row) => !row.superseded);
  if (
    active.some(
      (row) =>
        row.timeBasis !== "estimate" &&
        (row.kind === "delivered" ||
          row.kind === "cancelled" ||
          row.kind === "returned"),
    )
  )
    return null;
  const sources = new Map<
    string,
    { row: Observation; candidate: EtaCandidate }[]
  >();
  const newestFirst = active.sort(
    (a, b) =>
      Number(b.source.kind === "carrier_api") -
        Number(a.source.kind === "carrier_api") ||
      b.lastSeenAt.localeCompare(a.lastSeenAt) ||
      b.firstSeenAt.localeCompare(a.firstSeenAt) ||
      a.observationId.localeCompare(b.observationId),
  );
  for (const row of newestFirst) {
    if (
      row.timeBasis !== "estimate" ||
      row.kind !== "delivered" ||
      row.time.kind === "unknown" ||
      !datedShipmentEventTime.safeParse(row.time).success
    )
      continue;
    const day =
      row.time.kind === "instant"
        ? householdLocalDate(new Date(row.time.value))
        : row.time.value.slice(0, 10);
    const key = estimateSourceKey(row.source, emailSenders);
    const group = sources.get(key) ?? [];
    group.push({
      row,
      candidate: {
        day,
        rawStatus: row.rawStatus,
        bounds: row.estimateBounds,
        timeKind: row.time.kind,
        timeValue: row.time.value,
      },
    });
    sources.set(key, group);
  }
  const [primary, ...others] = [...sources.values()].flatMap((group) => {
    const first = group[0];
    if (!first) return [];
    const day = first.candidate.day;
    const candidates = group.map(({ candidate }) => candidate);
    const { bounds, window } = resolveDeliveryEstimate(day, candidates);
    return [
      {
        row: first.row,
        day,
        bounds,
        window,
        clock: resolveDeliveryEstimate(
          day,
          candidates.map((candidate) => ({ ...candidate, bounds: null })),
        ).window,
      },
    ];
  });
  if (!primary) return null;
  const conflicts = others.filter((other) => {
    if (other.day !== primary.day) return true;
    if (
      other.bounds &&
      primary.bounds &&
      (other.bounds.from !== primary.bounds.from ||
        other.bounds.until !== primary.bounds.until)
    )
      return true;
    return (
      other.clock !== null &&
      primary.clock !== null &&
      other.clock !== primary.clock
    );
  });
  return { primary, conflicts };
}

function deliveryForecastBlock(
  observations: readonly Observation[],
  emailSenders: ReadonlyMap<string, string | null>,
): ReportBlock[] {
  const forecasts = currentDeliveryForecasts(observations, emailSenders);
  if (!forecasts) return [];
  const { primary, conflicts } = forecasts;
  return [
    {
      kind: "records",
      title: "Delivery estimates",
      empty: "No current delivery estimates.",
      rows: [primary, ...conflicts].map(
        ({ row, day, bounds, window }, index) => ({
          entity: null,
          id: null,
          key: row.observationId,
          trailing: null,
          title:
            bounds && bounds.from !== bounds.until && window
              ? window
              : [formatCalendarDay(day, "monthDay"), window]
                  .filter(Boolean)
                  .join(" · "),
          badges: [
            {
              label:
                index > 0
                  ? "Conflicting estimate"
                  : row.source.kind === "carrier_api"
                    ? "Latest carrier estimate"
                    : "Latest reported estimate",
              tone: index > 0 ? "warning" : "muted",
            },
          ],
          lines: [
            ...sourceLines([row]),
            {
              text: `Last seen ${formatTimestamp(row.lastSeenAt)}`,
              tone: "muted",
            },
          ],
        }),
      ),
    },
  ];
}

export async function shipmentTrackingReport(
  db: Database,
  code: string,
): Promise<ReportBlock[]> {
  const report = await readShipmentTimeline(db, code);
  const emailCodes = [
    ...new Set(
      report.observations.flatMap((row) =>
        row.source.kind === "email" ? [row.source.emailId] : [],
      ),
    ),
  ];
  const received = emailCodes.length
    ? await getDb(db)
        .select({
          code: email.shortcode,
          receivedAt: email.receivedAt,
          sender: email.sender,
        })
        .from(email)
        .where(inArray(email.shortcode, emailCodes))
    : [];
  const receivedAt = new Map(
    received.map((row) => [row.code, row.receivedAt?.toISOString()]),
  );
  const emailSenders = new Map(
    received.map((row) => [row.code, senderAddress(row.sender)]),
  );
  const reportingTime = (row: (typeof report.observations)[number]) =>
    row.source.kind === "email"
      ? receivedAt.get(row.source.emailId)
      : undefined;
  const observations = new Map(
    report.observations.map((row) => [row.observationId, row]),
  );
  const actualTimeline = report.timeline.filter(
    (row) => row.event.timeBasis !== "estimate",
  );
  return [
    ...deliveryForecastBlock(report.observations, emailSenders),
    {
      kind: "records",
      presentation: "timeline",
      empty: "No tracking events recorded.",
      // Preserve the reconciler's ordering; receipt fallbacks are not carrier event times.
      rows: actualTimeline.map((row): ReportRecordRow => {
        const sources = row.observationIds.flatMap((id) => {
          const observation = observations.get(id);
          return observation ? [observation] : [];
        });
        const reportedAt = sources
          .flatMap((source) => {
            const receipt = reportingTime(source);
            return receipt ? [receipt] : [];
          })
          .sort()[0];
        return {
          entity: null,
          id: null,
          key: row.observationIds.join(":"),
          title: row.event.rawStatus,
          trailing: null,
          time: eventTime(row.event, reportedAt),
          state: {
            kind: row.event.kind === "exception" ? "warning" : "done",
            label: observationLabel(row.event),
          },
          badges: [
            {
              label: observationLabel(row.event),
              tone: row.event.kind === "exception" ? "warning" : "muted",
            },
          ],
          lines: [
            ...(row.event.timeBasis === "notification_received"
              ? [{ text: "Notification received", tone: "muted" as const }]
              : []),
            ...(row.event.location ? [{ text: row.event.location }] : []),
            ...sourceLines(sources),
          ],
        };
      }),
    },
    {
      kind: "records",
      disclosureLabel: `Retained observations (${report.observations.length})`,
      empty: "No source evidence recorded.",
      rows: report.observations.map((row): ReportRecordRow => ({
        entity: null,
        id: null,
        key: row.observationId,
        title: row.rawStatus,
        trailing: forecastDetail(row),
        time: eventTime(row, reportingTime(row)),
        badges: [
          {
            label: observationLabel(row),
            tone: row.kind === "exception" ? "warning" : "muted",
          },
          ...(row.superseded
            ? [{ label: "Superseded", tone: "muted" as const }]
            : []),
        ],
        lines: [
          ...(row.timeBasis === "notification_received"
            ? [{ text: "Notification received", tone: "muted" as const }]
            : []),
          ...(row.location ? [{ text: row.location }] : []),
          ...sourceLines([row]),
          {
            text: `First seen ${formatTimestamp(row.firstSeenAt)} · Last seen ${formatTimestamp(row.lastSeenAt)}`,
            tone: "muted",
          },
        ],
      })),
    },
  ];
}
