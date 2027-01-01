import type { ActorContext } from "@cubby/schemas/context";
import type {
  ReportBlock,
  ReportRecordRow,
  ReportTime,
} from "@cubby/schemas/entity-report";
import type { EventSource } from "@cubby/schemas/event-source";
import {
  datedShipmentEventTime,
  type ShipmentObservationInput,
} from "@cubby/schemas/shipment-evidence";
import {
  normalizeShipmentTrackingNumber,
  SHIPMENT_STATUS_LABELS,
} from "@cubby/schemas/shipment-fields";
import { inArray } from "drizzle-orm";
import { uniqBy } from "es-toolkit";

import { readParcelBrowserChecks } from "~/domains/retailer-capture/server/repo/browser-evidence";
import { readShipmentTimeline } from "~/domains/shipment/server/repo/timeline";
import { formatCalendarDay, formatTimestamp } from "~/lib/date-format";
import { householdLocalDate } from "~/lib/household-date";
import { senderAddress } from "~/lib/vendor/domains";
import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { email } from "~/server/db/schema";
import type { ReportViewer } from "~/server/generic/entity-report/repo/records";

import { type EtaCandidate, resolveDeliveryEstimate } from "./delivery-state";
import { formatDeliveryEstimateBounds } from "./estimate";

type Timeline = Awaited<ReturnType<typeof readShipmentTimeline>>;
type Observation = Timeline["observations"][number];

const forecastDetail = (event: ShipmentObservationInput) =>
  event.timeBasis === "estimate"
    ? formatDeliveryEstimateBounds(event.estimateBounds)
    : null;

// Observation copy describes the evidence for a stage, rather than the shipment's current state.
const eventLabels = {
  ...SHIPMENT_STATUS_LABELS,
  vendor_shipped: "Seller reported shipped",
  carrier_possession: "Carrier possession",
  delivery_attempt: "Delivery attempted",
  exception: "Exception",
} satisfies Record<ShipmentObservationInput["kind"], string>;

const observationLabel = (event: ShipmentObservationInput) =>
  event.timeBasis === "estimate"
    ? event.kind === "delivered"
      ? "Estimated delivery"
      : `Estimated: ${eventLabels[event.kind].toLowerCase()}`
    : eventLabels[event.kind];

/** Replace bare machine tokens (`in_transit`, `pre_transit`) with readable stage labels. */
function humanizeTimelineTitle(event: ShipmentObservationInput): string {
  const trimmed = event.rawStatus.trim();
  if (/^[a-z]+(?:_[a-z]+)+$/.test(trimmed)) {
    return observationLabel(event);
  }
  return trimmed;
}

const REGION_CODES = new Set([
  "US",
  "USA",
  "UK",
  "AU",
  "CA",
  "AL",
  "AK",
  "AZ",
  "AR",
  "CO",
  "CT",
  "DE",
  "FL",
  "GA",
  "HI",
  "ID",
  "IL",
  "IN",
  "IA",
  "KS",
  "KY",
  "LA",
  "ME",
  "MD",
  "MA",
  "MI",
  "MN",
  "MS",
  "MO",
  "MT",
  "NE",
  "NV",
  "NH",
  "NJ",
  "NM",
  "NY",
  "NC",
  "ND",
  "OH",
  "OK",
  "OR",
  "PA",
  "RI",
  "SC",
  "SD",
  "TN",
  "TX",
  "UT",
  "VT",
  "VA",
  "WA",
  "WV",
  "WI",
  "WY",
  "DC",
  "PR",
  "NSW",
  "VIC",
  "QLD",
]);

/** Clean ALL-CAPS carrier scan locations ("EXAMPLE CITY CA" -> "Example City, CA") while preserving mixed-case text. */
function formatCarrierLocation(location: string): string {
  const trimmed = location.trim().replace(/\s+/g, " ");
  if (!trimmed || trimmed !== trimmed.toUpperCase() || !/[A-Z]/.test(trimmed)) {
    return trimmed;
  }
  const normalized = trimmed.replace(
    /^([A-Z][A-Z .'-]+?)\s+([A-Z]{2})$/,
    (full, city: string, code: string) =>
      REGION_CODES.has(code) ? `${city}, ${code}` : full,
  );
  return normalized
    .split(", ")
    .map((segment) =>
      segment
        .split(" ")
        .map((word) => {
          if (REGION_CODES.has(word)) return word;
          return word.charAt(0) + word.slice(1).toLowerCase();
        })
        .join(" "),
    )
    .join(", ");
}

/** Stages that carry enough meaning to show a chip on a scan row (skipping routine transit/unknown noise and states already badged by `state`). */
const SIGNAL_TIMELINE_KINDS = new Set<ShipmentObservationInput["kind"]>([
  "carrier_possession",
  "out_for_delivery",
  "delivered",
  "returned",
  "cancelled",
]);

function timelineRowBadges(
  event: ShipmentObservationInput,
  title: string,
): ReportRecordRow["badges"] {
  if (!SIGNAL_TIMELINE_KINDS.has(event.kind)) return [];
  const label = observationLabel(event);
  if (title.toLowerCase() === label.toLowerCase()) return [];
  const tone =
    event.kind === "delivered" ? ("positive" as const) : ("muted" as const);
  return [{ label, tone }];
}

function timelineRowState(
  event: ShipmentObservationInput,
): NonNullable<ReportRecordRow["state"]> {
  if (event.kind === "exception")
    return { kind: "failed", label: observationLabel(event) };
  if (event.kind === "delayed" || event.kind === "delivery_attempt")
    return { kind: "warning", label: observationLabel(event) };
  return { kind: "done", label: observationLabel(event) };
}

const eventTime = (
  event: ShipmentObservationInput,
  receiptAt?: string,
): ReportTime =>
  event.time.kind === "unknown"
    ? { kind: "unknown", ...(receiptAt ? { receiptAt } : {}) }
    : event.time;

interface SourceContext {
  emailSenders: ReadonlyMap<string, string | null>;
  primaryTracking: string | null;
}

/** An observation's source in words; the parcel's own feed needs no number. */
function eventSourceOf(
  source: Observation["source"],
  { emailSenders, primaryTracking }: SourceContext,
): EventSource {
  switch (source.kind) {
    case "email": {
      const domain = emailSenders.get(source.emailId)?.split("@")[1];
      return {
        icon: "email",
        label: domain ? `Email from ${domain}` : `Email ${source.emailId}`,
        ref: { entity: "email", id: source.emailId },
      };
    }
    case "shop_order":
      return {
        icon: "shopOrder",
        label: "Shop",
        ref: { entity: "shopOrder", id: source.shopOrderId },
      };
    case "tracking_page":
      return { icon: "web", label: "Carrier tracking", url: source.url };
    case "carrier_api":
      return {
        icon: "shipment",
        label:
          primaryTracking !== null &&
          normalizeShipmentTrackingNumber(source.trackingNumber) ===
            normalizeShipmentTrackingNumber(primaryTracking)
            ? "Parcel"
            : `Parcel · ${source.carrierCode} ${source.trackingNumber}`,
      };
    case "sms_message":
      return { icon: "textMessage", label: `Text from ${source.sender}` };
    case "sms_export":
      return {
        icon: "textMessage",
        label: `Text from ${source.sender} · ${source.fileName}`,
      };
  }
}

/** Each distinct source of these observations. */
const eventSources = (
  rows: readonly Observation[],
  context: SourceContext,
): EventSource[] =>
  uniqBy(
    rows.map((row) => eventSourceOf(row.source, context)),
    (source) => source.ref?.id ?? source.url ?? source.label,
  );

/** The number the parcel is followed by: the carrier feed's, else the first one reported. */
const primaryTrackingNumber = (
  observations: readonly Observation[],
): string | null => {
  const active = observations.filter((row) => !row.superseded);
  return (
    active.find((row) => row.source.kind === "carrier_api")?.trackingNumber ??
    active.find((row) => row.trackingNumber)?.trackingNumber ??
    null
  );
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
          sources: eventSources([row], {
            emailSenders,
            primaryTracking: primaryTrackingNumber(observations),
          }),
          lines: [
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
  viewer?: ReportViewer,
  actor?: ActorContext,
): Promise<ReportBlock[]> {
  const [report, party] = await Promise.all([
    readShipmentTimeline(db, code),
    actor && viewer ? viewer() : null,
  ]);
  const browserCheck =
    actor && party
      ? await readParcelBrowserChecks(
          db,
          { userId: actor.userId, ledgerPartyId: party.id },
          code,
        )
      : null;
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
  const sourceContext = {
    emailSenders,
    primaryTracking: primaryTrackingNumber(report.observations),
  };
  const hasStatedCarrierScans = actualTimeline.some(
    (row) =>
      row.event.timeBasis !== "notification_received" &&
      row.event.kind !== "unknown",
  );
  const isLowSignalDigest = (row: (typeof actualTimeline)[number]) =>
    hasStatedCarrierScans &&
    row.event.timeBasis === "notification_received" &&
    (row.event.kind === "unknown" || row.event.kind === "label_created") &&
    row.observationIds.every(
      (id) => observations.get(id)?.source.kind === "email",
    );
  const primaryTimeline = actualTimeline
    .filter((row) => !isLowSignalDigest(row))
    .toReversed();
  const digestMentions = actualTimeline
    .filter((row) => isLowSignalDigest(row))
    .toReversed();

  const buildTimelineRow = (
    row: (typeof actualTimeline)[number],
    options: { omitCarrierBoilerplate: boolean; includeState: boolean },
  ): ReportRecordRow => {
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
    const title = humanizeTimelineTitle(row.event);
    const location = row.event.location
      ? formatCarrierLocation(row.event.location)
      : null;
    const badges = timelineRowBadges(row.event, title);
    return {
      entity: null,
      id: null,
      key: row.observationIds.join(":"),
      title,
      trailing: null,
      time: eventTime(row.event, reportedAt),
      ...(options.includeState ? { state: timelineRowState(row.event) } : {}),
      ...(badges?.length ? { badges } : {}),
      sources: eventSources(sources, sourceContext),
      lines: [
        ...(row.event.timeBasis === "notification_received" &&
        !options.omitCarrierBoilerplate
          ? [{ text: "Notification received", tone: "muted" as const }]
          : []),
        ...(location ? [{ text: location, tone: "muted" as const }] : []),
      ],
    };
  };

  return [
    ...deliveryForecastBlock(report.observations, emailSenders),
    {
      kind: "records",
      presentation: "timeline",
      empty: "No tracking events recorded.",
      // Newest-first for scanning; receipt fallbacks remain labeled separately.
      rows: primaryTimeline.map((row) =>
        buildTimelineRow(row, {
          omitCarrierBoilerplate: true,
          includeState: true,
        }),
      ),
    },
    ...(browserCheck ? [browserChecksBlock(browserCheck)] : []),
    ...(digestMentions.length > 0
      ? [
          {
            kind: "records" as const,
            disclosureLabel: `Mail digest mentions (${digestMentions.length})`,
            empty: "No mail digest mentions.",
            rows: digestMentions.map((row) =>
              buildTimelineRow(row, {
                omitCarrierBoilerplate: false,
                includeState: false,
              }),
            ),
          },
        ]
      : []),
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
        sources: eventSources([row], sourceContext),
        lines: [
          ...(row.timeBasis === "notification_received"
            ? [{ text: "Notification received", tone: "muted" as const }]
            : []),
          ...(row.location ? [{ text: row.location }] : []),
          {
            text: `First seen ${formatTimestamp(row.firstSeenAt)} · Last seen ${formatTimestamp(row.lastSeenAt)}`,
            tone: "muted",
          },
        ],
      })),
    },
  ];
}

function browserChecksBlock(
  check: NonNullable<Awaited<ReturnType<typeof readParcelBrowserChecks>>>,
): ReportBlock {
  const { latest, lastSuccess, nextAt } = check;
  const result = latest.result;
  const reason = result?.kind === "refused" ? result.reason : null;
  const available = nextAt
    ? `Earliest next Chrome check ${formatTimestamp(nextAt.toISOString())}.`
    : result?.kind === "carrier_tracking" && result.status === "delivered"
      ? "Automatic Chrome checks ended after delivery was verified."
      : !check.eligible
        ? "The parcel is closed or outside the automatic tracking window."
        : null;
  const wait =
    reason === "challenge"
      ? "Clear carrier verification in Chrome and resume package checks."
      : reason === "permission"
        ? "Restore carrier site access in Chrome and resume package checks."
        : check.quietHours
          ? "Automatic checks wait until quiet hours end."
          : nextAt
            ? "An available Chrome browser needs tracking and carrier site access."
            : null;
  return {
    kind: "records",
    title: "Chrome tracking checks",
    empty: "No Chrome checks recorded.",
    rows: [
      {
        entity: "run",
        id: latest.run,
        trailing: null,
        title:
          result?.kind === "carrier_tracking"
            ? `Checked · ${SHIPMENT_STATUS_LABELS[result.status]}`
            : reason
              ? `Check stopped · ${reason.replaceAll("_", " ")}`
              : check.pending
                ? "Check approved"
                : "Check ended",
        time: { kind: "instant", value: latest.at.toISOString() },
        lines: [available, wait].flatMap((text) => (text ? [{ text }] : [])),
      },
      ...(lastSuccess && lastSuccess.run !== latest.run
        ? [
            {
              entity: "run" as const,
              id: lastSuccess.run,
              trailing: null,
              title: `Last successful check · ${SHIPMENT_STATUS_LABELS[lastSuccess.status]}`,
              time: {
                kind: "instant" as const,
                value: lastSuccess.at.toISOString(),
              },
            },
          ]
        : []),
    ],
  };
}
