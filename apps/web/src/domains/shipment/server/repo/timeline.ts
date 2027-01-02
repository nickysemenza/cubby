import { parseEntityId } from "@cubby/schemas/identifiers";
import type {
  ShipmentEvidenceSource,
  ShipmentObservationInput,
} from "@cubby/schemas/shipment-evidence";
import {
  datedShipmentEventTime,
  shipmentTimelineOut,
} from "@cubby/schemas/shipment-evidence";
import { normalizeShipmentTrackingNumber } from "@cubby/schemas/shipment-fields";
import { and, eq, inArray } from "drizzle-orm";

import { HOUSEHOLD_TIMEZONE, householdLocalDate } from "~/lib/household-date";
import { roundTo } from "~/lib/round-to";
import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  shipment,
  shipmentObservation,
  shipmentSourceCapture,
  shipmentObservationCapture,
  purchase,
} from "~/server/db/schema";
import { resolveEntityIdentity } from "~/server/entity-kernel/repo/entity-identity";
import { constraintViolation } from "~/server/errors/app-error";
import {
  canonicalJson,
  jsonSnapshot,
  sha256CanonicalJson,
} from "~/server/lib/canonical-json";

export async function canonicalShipment(
  db: Database,
  code: string,
  options: { followRedirect?: boolean; lock?: boolean } = {},
) {
  const { followRedirect = false, lock = true } = options;
  const identity = await resolveEntityIdentity(db, code);
  const id =
    identity.state === "live" && identity.kind === "shipment"
      ? identity.id
      : followRedirect &&
          identity.state === "redirected" &&
          identity.kind === "shipment" &&
          !identity.canonicalDeletedAt
        ? identity.canonicalId
        : null;
  if (!id)
    return constraintViolation(
      "The Shipment is missing, deleted or merged; use its current SHIP reference for writes.",
    );
  const query = getDb(db)
    .select()
    .from(shipment)
    .where(
      and(eq(shipment.id, parseEntityId("shipment", id)), notDeleted(shipment)),
    )
    .limit(1);
  const [row] = lock ? await query.for("update") : await query;
  if (!row) return constraintViolation("The Shipment is no longer available.");
  return row;
}

let householdTimestampFormat: Intl.DateTimeFormat | undefined;

function householdLocalClock(date: Date): string {
  // oxlint-disable-next-line cubby/no-inline-display-format -- a lexical ordering key
  householdTimestampFormat ??= new Intl.DateTimeFormat("en-GB", {
    timeZone: HOUSEHOLD_TIMEZONE,
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  return householdTimestampFormat.format(date);
}

const ISO_LOCAL_SORT =
  /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}:\d{2})(?::(\d{2}))?)?$/u;

type TimelineSortKey = {
  dated: boolean;
  day: string;
  hasClock: boolean;
  clock: string;
  estimate: boolean;
  instantMs: number | null;
};

function timelineSortKey(event: ShipmentObservationInput): TimelineSortKey {
  const estimate = event.timeBasis === "estimate";
  const time = event.time;
  if (time.kind === "instant") {
    const ms = Date.parse(time.value);
    if (Number.isFinite(ms)) {
      const date = new Date(ms);
      return {
        dated: true,
        day: householdLocalDate(date),
        hasClock: true,
        clock: householdLocalClock(date),
        estimate,
        instantMs: ms,
      };
    }
  } else if (time.kind === "date") {
    return {
      dated: true,
      day: time.value,
      hasClock: false,
      clock: "",
      estimate,
      instantMs: null,
    };
  } else if (time.kind === "local") {
    const match = ISO_LOCAL_SORT.exec(time.value.trim());
    if (match) {
      return {
        dated: true,
        day: match[1]!,
        hasClock: Boolean(match[2]),
        clock: match[2] ? `${match[2]}:${match[3] ?? "00"}` : "",
        estimate,
        instantMs: null,
      };
    }
  }
  return {
    dated: false,
    day: "",
    hasClock: false,
    clock: "",
    estimate,
    instantMs: null,
  };
}

function compareTimelineSortKeys(
  a: TimelineSortKey,
  b: TimelineSortKey,
): number {
  if (a.dated !== b.dated) return a.dated ? -1 : 1;
  if (!a.dated) return 0;
  const byDay = a.day.localeCompare(b.day);
  if (byDay !== 0) return byDay;
  if (a.hasClock !== b.hasClock) return a.hasClock ? 1 : -1;
  if (a.hasClock) {
    const byClock = a.clock.localeCompare(b.clock);
    if (byClock !== 0) return byClock;
  }
  if (a.estimate !== b.estimate) return a.estimate ? 1 : -1;
  if (a.instantMs === null) return b.instantMs === null ? 0 : -1;
  if (b.instantMs === null) return 1;
  return a.instantMs - b.instantMs;
}

function normalizedLocalTimeKey(value: string): string | null {
  const match = ISO_LOCAL_SORT.exec(value.trim());
  if (!match || !match[2]) return null;
  const seconds = match[3] && match[3] !== "00" ? `:${match[3]}` : "";
  return `${match[1]}T${match[2]}${seconds}`;
}

export function reconcileShipmentTimeline(
  events: readonly {
    id: string;
    event: ShipmentObservationInput;
    superseded: boolean;
  }[],
) {
  const groups = new Map<
    string,
    { event: ShipmentObservationInput; observationIds: string[] }
  >();
  for (const observation of events) {
    if (observation.superseded) continue;
    const event = observation.event;
    // Coarse date-only or unknown timestamps cannot prove two similar scans describe
    // the same occurrence; exact instants and exact local wall-clock scans with the
    // same status, location, and carrier can.
    const localKey =
      event.time.kind === "local"
        ? normalizedLocalTimeKey(event.time.value)
        : null;
    const key =
      event.time.kind === "instant"
        ? canonicalJson(
            jsonSnapshot.parse({
              kind: event.kind,
              timeBasis: event.timeBasis ?? "stated_event",
              time: new Date(event.time.value).toISOString(),
              carrier: event.carrierId ?? event.carrierName,
              location: event.location?.trim().toLowerCase() ?? null,
              trackingNumber: event.trackingNumber
                ? normalizeShipmentTrackingNumber(event.trackingNumber)
                : null,
              ...(event.kind === "unknown"
                ? { rawStatus: event.rawStatus }
                : {}),
            }),
          )
        : event.time.kind === "local" && localKey !== null
          ? canonicalJson(
              jsonSnapshot.parse({
                kind: event.kind,
                timeBasis: event.timeBasis ?? "stated_event",
                localTime: localKey,
                timezone: event.time.timezone ?? null,
                carrier: event.carrierId ?? event.carrierName,
                location: event.location?.trim().toLowerCase() ?? null,
                trackingNumber: event.trackingNumber
                  ? normalizeShipmentTrackingNumber(event.trackingNumber)
                  : null,
                rawStatus: event.rawStatus.trim().toLowerCase(),
              }),
            )
          : observation.id;
    const prior = groups.get(key);
    if (prior) prior.observationIds.push(observation.id);
    else groups.set(key, { event, observationIds: [observation.id] });
  }
  return [...groups.values()].sort((a, b) =>
    compareTimelineSortKeys(timelineSortKey(a.event), timelineSortKey(b.event)),
  );
}

/** Classify the reconciled evidence once for time buckets, list filters and pivots. */
export function classifyShipmentActivity(
  timeline: ReturnType<typeof reconcileShipmentTimeline>,
  createdAt: Date,
  verifiedDelivery = shipmentMilestones(
    timeline.map(({ event }) => event),
    null,
  ).deliveredAt,
) {
  if (verifiedDelivery) {
    return {
      shipmentStatus: "delivered" as const,
      activityDate: householdLocalDate(new Date(verifiedDelivery)),
    };
  }
  const observed = timeline.findLast(({ event }) => {
    const key = timelineSortKey(event);
    return key.dated && !key.estimate;
  });
  return {
    shipmentStatus:
      observed?.event.kind ??
      timeline.at(-1)?.event.kind ??
      ("created" as const),
    activityDate: observed
      ? timelineSortKey(observed.event).day
      : householdLocalDate(createdAt),
  };
}

/** Summary endpoints preserve date precision; capture/observation times never fill gaps. */
export function shipmentEventSummary(
  timeline: ReturnType<typeof reconcileShipmentTimeline>,
) {
  // First/last describe retained observations, including dated forecasts.
  // Delivery milestones and quality independently require actual event evidence.
  const dated = timeline.flatMap<
    Extract<ShipmentObservationInput["time"], { kind: "instant" | "date" }>
  >(({ event }) => {
    const time = event.time;
    if (time.kind === "instant")
      return [{ ...time, value: new Date(time.value).toISOString() }];
    if (time.kind === "date") return [time];
    // A local clock still establishes its literal calendar day without inventing an offset.
    if (time.kind === "local") {
      const date = time.value.slice(0, 10);
      if (datedShipmentEventTime.safeParse(time).success)
        return [{ kind: "date", value: date }];
    }
    return [];
  });
  const day = (time: (typeof dated)[number]) =>
    time.kind === "date"
      ? time.value
      : householdLocalDate(new Date(time.value));
  // Compare mixed precision in household calendar days; midnight is only a sorting anchor.
  const epoch = (time: (typeof dated)[number]) => Date.parse(time.value);
  dated.sort((a, b) => day(a).localeCompare(day(b)) || epoch(a) - epoch(b));
  const first = dated[0];
  const last = dated.at(-1);
  const coarse = first?.kind === "date" || last?.kind === "date";
  const hours =
    !first || !last || dated.length < 2
      ? null
      : coarse
        ? (Date.parse(day(last)) - Date.parse(day(first))) / 3600000
        : (epoch(last) - epoch(first)) / 3600000;
  return {
    firstEventDate: first ? day(first) : null,
    lastEventDate: last ? day(last) : null,
    eventSpanHours: hours,
    eventSpanLabel:
      hours === null
        ? null
        : coarse
          ? `${hours / 24}d`
          : `${roundTo(hours, 2)}h`,
    eventCount: timeline.length,
  };
}

export function shipmentMilestones(
  events: readonly ShipmentObservationInput[],
  orderedAt: string | null,
) {
  const conflicts: string[] = [];
  const exact = (kind: ShipmentObservationInput["kind"], first: boolean) => {
    const observations = events.filter(
      (event) => event.kind === kind && event.timeBasis !== "estimate",
    );
    if (
      !observations.length ||
      observations.some(
        (event) =>
          event.time.kind !== "instant" ||
          event.timeBasis === "notification_received",
      )
    )
      return null;
    const instants = [
      ...new Set(
        observations.flatMap((event) =>
          event.time.kind === "instant"
            ? [new Date(event.time.value).toISOString()]
            : [],
        ),
      ),
    ].sort();
    if (!first && instants.length > 1) {
      conflicts.push("Sources report different delivery times.");
      return null;
    }
    return instants[0] ?? null;
  };
  const carrierPossessionAt = exact("carrier_possession", true);
  const deliveredAt = exact("delivered", false);
  const hours = (start: string | null, end: string | null) => {
    if (!start || !end) return null;
    const duration = (Date.parse(end) - Date.parse(start)) / 3600000;
    if (!Number.isFinite(duration)) return null;
    if (duration < 0) {
      conflicts.push("Milestone timestamps are out of order.");
      return null;
    }
    return duration;
  };
  // Purchase dates are often date-only. Midnight is not an observed order timestamp.
  const orderInstant =
    orderedAt && /T.*(?:Z|[+-]\d{2}:\d{2})$/.test(orderedAt) ? orderedAt : null;
  return {
    carrierPossessionAt,
    deliveredAt,
    fulfillmentHours: hours(orderInstant, carrierPossessionAt),
    transitHours: hours(carrierPossessionAt, deliveredAt),
    totalWaitHours: hours(orderInstant, deliveredAt),
    conflicts: [...new Set(conflicts)],
  };
}

function publicTimelineSource(source: ShipmentEvidenceSource) {
  if (source.kind === "email") return source;
  if (source.kind === "shop_order") {
    const { content: _content, ...summary } = source;
    return summary;
  }
  if (source.kind === "tracking_page")
    return {
      kind: source.kind,
      url: source.url,
      externalKey: source.externalKey,
      capturedAt: source.capturedAt,
    };
  if (source.kind === "carrier_api" || source.kind === "sms_message") {
    const { content: _content, ...summary } = source;
    return summary;
  }
  return {
    kind: source.kind,
    externalKey: source.externalKey,
    fileName: source.fileName,
    sender: source.sender,
    sentAt: source.sentAt,
    capturedAt: source.capturedAt,
  };
}

// A retained revision keeps this reference across parcel corrections and merges.
export const shipmentEvidenceRef = (observationId: string) =>
  sha256CanonicalJson(["shipmentObservation", observationId]);

export async function readShipmentTimeline(db: Database, code: string) {
  const row = await canonicalShipment(db, code, {
    followRedirect: true,
    lock: false,
  });
  const records = await getDb(db)
    .select({
      observation: shipmentObservation,
      source: shipmentSourceCapture.source,
    })
    .from(shipmentObservation)
    .innerJoin(
      shipmentSourceCapture,
      eq(shipmentSourceCapture.id, shipmentObservation.sourceCaptureId),
    )
    .where(eq(shipmentObservation.shipmentId, row.id));
  const memberships = records.length
    ? await getDb(db)
        .select({
          observationId: shipmentObservationCapture.observationId,
          captureId: shipmentObservationCapture.captureId,
          source: shipmentSourceCapture.source,
        })
        .from(shipmentObservationCapture)
        .innerJoin(
          shipmentSourceCapture,
          eq(shipmentSourceCapture.id, shipmentObservationCapture.captureId),
        )
        .where(
          inArray(
            shipmentObservationCapture.observationId,
            records.map((record) => record.observation.id),
          ),
        )
    : [];
  const observations = await Promise.all(
    records.map(async ({ observation, source }) => ({
      ...observation.event,
      evidenceRef: await shipmentEvidenceRef(observation.id),
      observationId: observation.id,
      sourceCaptureId: observation.sourceCaptureId,
      sourcePackageId: observation.sourcePackageId,
      captureIds: memberships
        .filter((membership) => membership.observationId === observation.id)
        .map((membership) => membership.captureId),
      source: publicTimelineSource(source),
      captureSources: memberships
        .filter((membership) => membership.observationId === observation.id)
        .map((membership) => ({
          captureId: membership.captureId,
          source: publicTimelineSource(membership.source),
        })),
      firstSeenAt: observation.firstSeenAt.toISOString(),
      lastSeenAt: observation.lastSeenAt.toISOString(),
      superseded: observation.supersededById !== null,
      supersededByObservationId: observation.supersededById,
      memberReviewed: observation.memberReviewed,
    })),
  );
  const timeline = reconcileShipmentTimeline(
    records.map(({ observation }) => ({
      id: observation.id,
      event: observation.event,
      superseded: observation.supersededById !== null,
    })),
  );
  const [order] = row.purchaseId
    ? await getDb(db)
        .select({ date: purchase.date })
        .from(purchase)
        .where(and(eq(purchase.id, row.purchaseId), notDeleted(purchase)))
        .limit(1)
    : [];
  return shipmentTimelineOut.parse({
    shipmentId: row.shortcode,
    observations,
    timeline,
    milestones: shipmentMilestones(
      timeline.map((item) => item.event),
      order?.date ?? null,
    ),
  });
}
